import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { parse, serialize } from 'cookie';
import { Router, type Request, type Response } from 'express';
import * as handlers from '../../functions/src/index.js';
import { atomic, sql, secret } from './database.js';
import { Collection, DocumentReference, type DocumentData } from './documents.js';
import { HttpsError } from './runtime.js';

const derive = promisify(scrypt);
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const cookie = 'keyper_session_' + process.env.KEYPER_TENANT;
const doc = (path: string) => new DocumentReference(path);
const forbidden = () => new HttpsError('permission-denied', 'Permission denied');
function valid(condition: unknown, message = 'Invalid request'): asserts condition {
  if (!condition) throw new HttpsError('invalid-argument', message);
}
async function createUser(email: string, password: string, inviter?: string) {
  valid(
    typeof email === 'string' && /^[^\s@]+@[^\s@]+$/.test(email) && email.length <= 254,
    'Invalid email',
  );
  valid(
    typeof password === 'string' && password.length >= 8 && password.length <= 256,
    'Use 8–256 characters for the password',
  );
  const salt = randomBytes(16).toString('hex'),
    key = (await derive(password, salt, 64)) as Buffer;
  const uid = randomUUID();
  const res = await sql().query(
    'INSERT INTO accounts(uid,email,password,inviter) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
    [uid, email.toLowerCase(), salt + ':' + key.toString('hex'), inviter],
  );
  valid(res.rowCount, 'Email already registered');
  return { uid, email: email.toLowerCase(), displayName: null };
}
async function verify(email: string, password: string) {
  valid(typeof email === 'string' && typeof password === 'string' && password.length <= 256);
  const {
    rows: [account],
  } = await sql().query(
    'SELECT uid,email,name AS "displayName",password FROM accounts WHERE email=$1',
    [email.trim().toLowerCase()],
  );
  const [salt, key] = (account?.password ?? 'unknown:').split(':');
  const supplied = (await derive(password, salt, 64)) as Buffer;
  if (!account || !timingSafeEqual(supplied, Buffer.from(key, 'hex')))
    throw new HttpsError('unauthenticated', 'Invalid email or password');
  delete account.password;
  return account;
}
// A deployment is permanently bound to one customer. Never bootstrap again
// on a replacement task, even if the last owner deleted their organisation.
export async function bootstrap() {
  await atomic(async () => {
    if ((await sql().query('SELECT initialized FROM installation')).rows[0].initialized) return;
    const email = process.env.OWNER_EMAIL;
    if (!email) {
      if (process.env.ALLOW_LOCAL_SIGNUP === '1') return;
      throw Error('Initial setup requires OWNER_EMAIL and OWNER_PASSWORD_FILE');
    }
    const user = await createUser(email, secret('OWNER_PASSWORD'));
    const orgId = process.env.KEYPER_TENANT!;
    await doc('orgs/' + orgId).set({
      name: orgId,
      ownerUid: user.uid,
      timezone: process.env.TZ || 'Australia/Brisbane',
    });
    await doc('admins/' + user.uid).set({
      id: user.uid,
      email: user.email,
      name: 'Owner',
      orgId,
      admin: true,
      role: 'Owner',
      superadmin: true,
    });
    await sql().query('UPDATE installation SET initialized=true');
  });
}
const intent = new Set(
  'locks zones bookings users accessCodes accessCards accessHours passageSchedules fingerprints logs config wifiNetworks apiKeys gateways'.split(
    ' ',
  ),
);
const requests = new Set(['opCancels', 'opRetries', 'settingsRequests']);
function active(p?: DocumentData) {
  return (
    !!p?.orgId &&
    (p.admin === true ||
      p.superadmin === true ||
      ['Owner', 'Administrator', 'Operator'].includes(p.role))
  );
}
function owner(p?: DocumentData) {
  return active(p) && (p?.role === 'Owner' || p?.superadmin === true);
}
function allowed(path: string, p: DocumentData | undefined, write: boolean) {
  const a = path.split('/');
  if (!active(p)) return false;
  if (a[0] === 'firmware' && a.length === 2) return !write;
  if (a[0] === 'admins' && a.length === 2) return !write;
  if (a[0] !== 'orgs' || p!.orgId !== a[1]) return false;
  if (a.length === 2) return !write || owner(p);
  if (a.length === 4) return intent.has(a[2]) || (!write && a[2] === 'lockState');
  return (
    a.length === 6 &&
    ((a[2] === 'locks' && requests.has(a[4])) ||
      (!write &&
        ((a[2] === 'gateways' && a[4] === 'logs') ||
          (a[2] === 'lockState' && a[4] === 'attempts'))))
  );
}
async function write(uid: string, profile: DocumentData | undefined, entry: DocumentData) {
  const { path, action, data = {} } = entry;
  valid(
    typeof path === 'string' &&
      ['set', 'update', 'delete'].includes(action) &&
      data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      !Object.hasOwn(data, '$transform'),
  );
  const ref = doc(path),
    parts = path.split('/');
  const old = (await ref.get()).data();
  const accountPath = parts.length === 2 && parts[0] === 'admins';
  const orgPath = parts.length === 2 && parts[0] === 'orgs';
  if (accountPath) {
    const selfSetup = !profile && !old && uid === ref.id;
    if (!selfSetup && !owner(profile) && !(profile && uid === ref.id)) throw forbidden();
    if (action === 'delete' && (!old || uid === ref.id || !owner(profile))) throw forbidden();
    if (!old && !selfSetup) {
      const invited = await sql().query('SELECT 1 FROM accounts WHERE uid=$1 AND inviter=$2', [
        ref.id,
        uid,
      ]);
      if (!invited.rowCount) throw forbidden();
    }
  } else if (orgPath && !old) {
    if (
      profile ||
      action !== 'set' ||
      data.ownerUid !== uid ||
      (await new Collection('orgs').limit(1).get()).size
    )
      throw forbidden();
  } else if (!allowed(path, profile, true) || (parts.length === 6 && (old || action !== 'set')))
    throw forbidden();
  await ref.write(action, data, { merge: entry.merge === true });
  if (!accountPath && !orgPath) return;
  const next = (await ref.get()).data();
  if (orgPath) {
    if (!next || next.ownerUid !== (old?.ownerUid ?? uid)) throw forbidden();
  } else if (next) {
    if (
      next.id !== ref.id ||
      next.platformAdmin ||
      typeof next.orgId !== 'string' ||
      next.orgId.includes('/')
    )
      throw forbidden();
    if (!profile) {
      if (next.role !== 'Owner' || (await doc('orgs/' + next.orgId).get()).get('ownerUid') !== uid)
        throw forbidden();
    } else if (
      next.orgId !== profile.orgId ||
      (!owner(profile) && ['role', 'admin', 'superadmin'].some((k) => old?.[k] !== next[k]))
    )
      throw forbidden();
  }
}
const calls = {
  getUnlockCredentials: handlers.getUnlockCredentials,
  firmwareFactoryImage: handlers.firmwareFactoryImage,
  slackTestPost: handlers.slackTestPost,
  setGatewayServer: handlers.setGatewayServer,
  deleteMyAccount: handlers.deleteMyAccount,
};
async function handle(req: Request, res: Response) {
  const body = req.body,
    path = req.path;
  const token = parse(req.headers.cookie ?? '')[cookie] ?? '';
  const digest = hash(token);
  const issue = (v: string) =>
    res.setHeader(
      'Set-Cookie',
      serialize(cookie, v, {
        httpOnly: true,
        secure: process.env.COOKIE_SECURE !== '0',
        sameSite: 'strict',
        path: '/',
        maxAge: v ? 604800 : 0,
      }),
    );
  if (path === '/auth/logout') {
    await sql().query('DELETE FROM sessions WHERE hash=$1', [digest]);
    issue('');
    return { ok: true };
  }
  if (path === '/auth/register' || path === '/auth/login') {
    const user =
      path === '/auth/login'
        ? await verify(body.email, body.password)
        : await atomic(async () => {
            if (
              process.env.ALLOW_LOCAL_SIGNUP !== '1' ||
              !(await sql().query('UPDATE installation SET initialized=true WHERE NOT initialized'))
                .rowCount
            )
              throw forbidden();
            return createUser(body.email, body.password);
          });
    const next = randomBytes(32).toString('hex');
    await sql().query('DELETE FROM sessions WHERE hash=$1 OR expires<=now()', [digest]);
    await sql().query('INSERT INTO sessions(hash,uid) VALUES($1,$2)', [hash(next), user.uid]);
    issue(next);
    return user;
  }
  const {
    rows: [session],
  } = await sql().query(
    `SELECT uid,email,name AS "displayName",extract(epoch FROM authenticated)::int AS auth_time
    FROM accounts JOIN sessions USING(uid) WHERE hash=$1 AND expires>now()`,
    [digest],
  );
  if (path === '/auth/session') return { user: session ?? null };
  if (!session) throw new HttpsError('unauthenticated', 'Sign in required');
  const { uid, auth_time } = session;
  const profile = (await doc('admins/' + uid).get()).data();
  switch (path) {
    case '/auth/profile': {
      valid(typeof body.displayName === 'string');
      const result = await sql().query(
        `UPDATE accounts SET name=$1 WHERE uid=$2 AND (uid=$3 OR
        (inviter=$3 AND NOT EXISTS(SELECT 1 FROM documents WHERE path='admins/'||$2::text)))`,
        [body.displayName, body.uid, uid],
      );
      if (!result.rowCount) throw forbidden();
      return { ok: true };
    }
    case '/auth/invite':
      if (!owner(profile)) throw forbidden();
      return createUser(body.email, body.password, uid);
    case '/auth/reauth':
      if ((await verify(body.email, body.password)).uid !== uid) throw forbidden();
      await sql().query('UPDATE sessions SET authenticated=now() WHERE hash=$1', [digest]);
      return { ok: true };
    case '/read': {
      valid(Array.isArray(body.reads) && body.reads.length <= 100);
      return Promise.all(
        body.reads.map(async (r: DocumentData) => {
          const { path, kind, constraints = [] } = r;
          valid(typeof path === 'string' && Array.isArray(constraints) && constraints.length <= 12);
          const collection = kind === 'collection';
          if (
            !(path === 'admins/' + uid && !collection) &&
            !allowed(path + (collection ? '/_' : ''), profile, false)
          )
            return { error: 'Permission denied' };
          const docs = collection
            ? (await new Collection(path, constraints).get()).docs
            : [await doc(path).get()];
          return {
            rows: docs.filter((d) => d.exists).map((d) => ({ path: d.ref.path, data: d.data() })),
          };
        }),
      );
    }
    case '/write': {
      valid(Array.isArray(body.writes) && body.writes.length <= 1000);
      await atomic(async () => {
        const current = (await doc('admins/' + uid).get()).data();
        for (const e of body.writes) await write(uid, current, e);
      });
      return { ok: true };
    }
  }
  const key = path.slice('/call/'.length) as keyof typeof calls;
  if (!path.startsWith('/call/') || !Object.hasOwn(calls, key) || !active(profile))
    throw forbidden();
  const invoke = () => calls[key]({ auth: { uid, token: { auth_time } }, data: body });
  if (key === 'deleteMyAccount') return atomic(invoke);
  return invoke();
}
export const admin = Router();
admin.post('*', (req, res, next) => {
  if (!req.is('application/json') || req.headers['sec-fetch-site'] === 'cross-site')
    return next(forbidden());
  handle(req, res)
    .then((data) => res.json(data))
    .catch(next);
});
