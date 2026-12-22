import { getAuth } from 'firebase-admin/auth';
import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { root } from './config.js';

// ─────────────────────────────────────────────────────────────────────────────
// Self-service account deletion (App Store 5.1.1(v) / Play account-deletion
// policy). An admin deletes themselves; when they are the org's last Owner the
// whole tenant goes with them — orgs/{id} recursively, every admin profile
// bound to it, and those Auth users. Physical locks keep whatever is already
// programmed on them; the client revokes the caller's master code first when
// the org survives (see src/services/account.ts).
// ─────────────────────────────────────────────────────────────────────────────

/** Seconds a sign-in stays fresh enough to delete; the client re-authenticates first. */
const RECENT_LOGIN = 300;

interface RosterEntry {
  id: string;
  role?: string;
  superadmin?: boolean;
  platformAdmin?: boolean;
}

/** True when `uid` is an Owner of the org and nobody else is. A platform admin
 *  parked in the org doesn't count — they're us, not the tenant. */
export function isLastOwner(uid: string, ownerUid: unknown, roster: RosterEntry[]): boolean {
  const isOwner = (a: RosterEntry) => a.platformAdmin !== true && (a.role === 'Owner' || a.superadmin === true);
  const callerOwns = ownerUid === uid || roster.some((a) => a.id === uid && isOwner(a));
  return callerOwns && !roster.some((a) => a.id !== uid && isOwner(a));
}

export async function deleteOwnAccount(req: CallableRequest<unknown>): Promise<{ orgDeleted: boolean }> {
  const auth = req.auth;
  if (!auth || auth.token.firebase?.sign_in_provider === 'anonymous') {
    throw new HttpsError('unauthenticated', 'sign-in required');
  }
  if (Date.now() / 1000 - (auth.token.auth_time ?? 0) > RECENT_LOGIN) {
    throw new HttpsError('failed-precondition', 'recent sign-in required');
  }
  const uid = auth.uid;
  const profile = (await root.doc(`admins/${uid}`).get()).data();
  // Platform admins are console-managed and span tenants; never self-serve.
  if (profile?.platformAdmin === true) {
    throw new HttpsError('failed-precondition', 'platform admins are removed from the console');
  }

  let uids = [uid];
  let orgDeleted = false;
  const orgId = typeof profile?.orgId === 'string' ? profile.orgId : '';
  if (orgId) {
    const [org, roster] = await Promise.all([
      root.doc(`orgs/${orgId}`).get(),
      root.collection('admins').where('orgId', '==', orgId).get(),
    ]);
    const entries = roster.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<RosterEntry, 'id'>) }));
    if (isLastOwner(uid, org.data()?.ownerUid, entries)) {
      // A platform admin parked in this org outlives it.
      uids = roster.docs.filter((d) => d.data().platformAdmin !== true).map((d) => d.id);
      if (!uids.includes(uid)) uids.push(uid);
      // purgeOnLockDelete fires per lock and finds nothing left — harmless.
      await root.recursiveDelete(root.doc(`orgs/${orgId}`));
      orgDeleted = true;
    }
  }
  await Promise.all(uids.map((id) => root.doc(`admins/${id}`).delete()));
  const res = await getAuth().deleteUsers(uids);
  if (res.failureCount) console.error('[account] auth delete failures', JSON.stringify(res.errors));
  console.log(`[account] deleted uid=${uid} org=${orgId || '-'} orgDeleted=${orgDeleted} users=${uids.length}`);
  return { orgDeleted };
}
