import { randomUUID, X509Certificate } from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { db } from './config.js';
import { HttpError } from './auth.js';

const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);

export function validServerBase(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > 256 ||
    !/^https:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?(?:\/[a-zA-Z0-9_.~-]+)*$/.test(value)
  )
    return false;
  try {
    const url = new URL(value);
    return (
      url.hostname.length <= 253 &&
      !/(^\.|\.\.|\.$)/.test(url.hostname) &&
      url.port !== '0' &&
      !value.split('/').some((part) => part === '.' || part === '..')
    );
  } catch {
    return false;
  }
}

// Only the non-secret operation name goes on the client-readable gateway.
// Never trust a device-supplied host to receive a key from a different request.
export async function queueServerProfile(req: CallableRequest) {
  const { gatewayId, keyId, action, base, key, ca = '' } = req.data ?? {};
  if (
    !validId(gatewayId) ||
    !validId(keyId) ||
    !validServerBase(base) ||
    (action !== 'test' && action !== 'switch')
  ) {
    throw new HttpsError('invalid-argument', 'Choose a gateway, source key and HTTPS API base.');
  }
  if (action === 'test') {
    if (
      typeof key !== 'string' ||
      !/^[!-~]{1,256}$/.test(key) ||
      !(await db.collection('apiKeys').where('key', '==', key).limit(1).get()).empty
    ) {
      throw new HttpsError('invalid-argument', 'Use a separate key issued by the target server.');
    }
    if (ca !== '') {
      try {
        if (
          typeof ca !== 'string' ||
          ca.length > 3072 ||
          !/^-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\r\n]+-----END CERTIFICATE-----$/.test(ca) ||
          !new X509Certificate(ca).ca
        )
          throw new Error();
      } catch {
        throw new HttpsError(
          'invalid-argument',
          'Supply one PEM CA certificate or leave it blank.',
        );
      }
    }
  }
  const gateway = db.doc('gateways/' + gatewayId);
  const transfer = db.doc('serverTransfers/' + gatewayId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(gateway);
    if (
      !snap.exists ||
      snap.get('serverProfile') !== 'firebase' ||
      snap.get('profileKeyId') !== keyId ||
      snap.get('meshMode') !== 'wifi' ||
      (snap.get('settings.meshMode') && snap.get('settings.meshMode') !== 'wifi') ||
      (action === 'switch' && snap.get('standaloneBase') !== base)
    ) {
      throw new HttpsError(
        'failed-precondition',
        'Check the gateway profile, direct WiFi and installed API key.',
      );
    }
    const prior = snap.get('profileRequest');
    if (
      prior &&
      ['queued', 'checking'].includes(prior.status) &&
      prior.expiresAt instanceof Timestamp &&
      prior.expiresAt.toMillis() > Date.now()
    ) {
      throw new HttpsError('failed-precondition', 'A server request is already in progress.');
    }
    const id = randomUUID();
    const expiresAt = Timestamp.fromMillis(Date.now() + 5 * 60_000);
    tx.set(transfer, {
      id,
      keyId,
      action,
      base,
      expiresAt,
      ...(action === 'test' ? { key, ca } : {}),
    });
    tx.update(gateway, {
      pendingOps: FieldValue.arrayUnion('server_profile'),
      profileRequest: { id, action, base, expiresAt, status: 'queued' },
    });
  });
}

export async function takeServerProfile(gatewayId: string, keyId: string) {
  if (!validId(gatewayId)) throw new HttpError(400, 'invalid gateway');
  const ref = db.doc('serverTransfers/' + gatewayId);
  return db.runTransaction(async (tx) => {
    const [transfer, gateway] = await tx.getAll(ref, db.doc('gateways/' + gatewayId));
    const d = transfer?.data();
    if (
      !d ||
      d.keyId !== keyId ||
      d.expiresAt.toMillis() <= Date.now() ||
      !gateway?.exists ||
      gateway.get('profileRequest.id') !== d.id ||
      gateway.get('profileKeyId') !== keyId ||
      gateway.get('meshMode') !== 'wifi' ||
      gateway.get('serverProfile') !== 'firebase'
    ) {
      throw new HttpError(403, 'profile request unavailable');
    }
    tx.delete(ref);
    tx.update(gateway.ref, { 'profileRequest.status': 'checking' });
    return {
      id: d.id,
      action: d.action,
      base: d.base,
      ...(d.action === 'test' ? { key: d.key, ca: d.ca } : {}),
    };
  });
}

export async function profileResult(gatewayId: string, keyId: string, id: unknown, ok: unknown) {
  if (!validId(gatewayId) || !validId(id) || typeof ok !== 'boolean')
    throw new HttpError(400, 'invalid profile result');
  const ref = db.doc('gateways/' + gatewayId);
  await db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const request = doc.get('profileRequest');
    if (doc.get('profileKeyId') !== keyId || request?.id !== id || request.status !== 'checking')
      throw new HttpError(409, 'obsolete profile result');
    tx.update(ref, {
      'profileRequest.status': ok ? (request.action === 'test' ? 'saved' : 'switching') : 'failed',
      ...(ok && request.action === 'test' ? { standaloneBase: request.base } : {}),
    });
  });
}

export async function pruneServerProfiles() {
  const expired = await db
    .collection('serverTransfers')
    .where('expiresAt', '<=', Timestamp.now())
    .limit(400)
    .get();
  if (expired.empty) return;
  const batch = db.batch();
  for (const doc of expired.docs) batch.delete(doc.ref, { lastUpdateTime: doc.updateTime });
  await batch.commit();
}
