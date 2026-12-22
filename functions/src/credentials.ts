import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import type { DocumentSnapshot } from 'firebase-admin/firestore';
import { db } from './config.js';
import type { LockSecret } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Vend unlock credentials to the phone app (callable getUnlockCredentials).
//
// The fleet's lock secrets live in lockSecrets/{mac}, which is firewalled from
// every client (firestore.rules: `allow read: if false`). Normally only the
// gateway drives a lock — it gets the secrets replayed on each job. The phone
// app, however, can be standing right next to a lock with no gateway in range,
// so it unlocks directly over BLE (see src/services/lock-control.ts). For that
// it needs the lock's per-lock AES key + unlock key, which this callable hands
// back to a signed-in caller.
//
// Two modes: pass a `mac` for one lock, or omit it to get EVERY lock's creds in a
// single round trip. The admin app does the latter on launch and caches the whole
// set, so the Nearby screen can unlock locks even with no network (see
// src/services/credentials-cache.ts). Either way the response is a `locks` array.
//
// We return the AES key, unlock key, version tuple AND adminPs. adminPs is needed
// because the phone can also act as a temporary gateway (claim + run ops, read
// battery, calibrate the clock), all of which require the admin handshake. Auth
// gate is `signed in`, matching firestore.rules' control-plane rule; tighten both
// to an admin custom claim when real admin auth lands. These are full lock secrets
// in the client's hands — see the security note in src/services/credentials-cache.ts.
// ─────────────────────────────────────────────────────────────────────────────

/** Canonicalise a MAC to "AA:BB:CC:DD:EE:FF" — the lockSecrets/{mac} doc-id form. */
function normalizeMac(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const hex = raw.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length < 2) return null;
  return hex.match(/.{1,2}/g)!.join(':');
}

/** The credential subset the phone needs to drive a lock, shaped to map onto LockData. */
export interface UnlockCredentials {
  mac: string;
  aesKeyHex: string;
  unlockKey: number;
  adminPs: number; // admin passcode — needed for management ops + battery + time calibrate
  version: {
    protocolType: number;
    subVersion: number;
    scene: number;
    groupId: number;
    orgId: number;
  };
}

/** Shape one lockSecrets doc into the credential subset, or null if it's incomplete. */
function toCredentials(mac: string, snap: DocumentSnapshot): UnlockCredentials | null {
  if (!snap.exists) return null;
  const s = snap.data() as LockSecret;
  if (typeof s.aesKeyHex !== 'string' || typeof s.unlockKey !== 'number') return null;
  return {
    mac,
    aesKeyHex: s.aesKeyHex,
    unlockKey: s.unlockKey,
    adminPs: typeof s.adminPs === 'number' ? s.adminPs : 0,
    version: {
      protocolType: s.protocolType,
      subVersion: s.subVersion,
      scene: s.scene,
      groupId: s.groupId,
      orgId: s.orgId,
    },
  };
}

export async function vendUnlockCredentials(
  request: CallableRequest<{ mac?: string }>,
): Promise<{ locks: UnlockCredentials[] }> {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'sign-in required to unlock');
  }

  const macArg = request.data?.mac;

  // Single-lock mode: a non-empty mac asks for just that lock.
  if (typeof macArg === 'string' && macArg.trim() !== '') {
    const mac = normalizeMac(macArg);
    if (!mac) {
      throw new HttpsError('invalid-argument', 'a valid lock MAC is required');
    }
    const cred = toCredentials(mac, await db.doc(`lockSecrets/${mac}`).get());
    if (!cred) {
      throw new HttpsError('not-found', `no stored credentials for lock ${mac} (is it adopted?)`);
    }
    return { locks: [cred] };
  }

  // Bulk mode: every adopted lock's creds (lockSecrets only exist for adopted
  // locks). The admin app caches this on launch for offline unlocking.
  const qs = await db.collection('lockSecrets').get();
  const locks = qs.docs
    .map((d) => toCredentials(d.id, d))
    .filter((c): c is UnlockCredentials => c !== null);
  return { locks };
}
