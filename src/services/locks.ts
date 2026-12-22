import {
  doc,
  collection,
  addDoc,
  setDoc,
  updateDoc,
  getDocs,
  query,
  where,
  writeBatch,
  arrayRemove,
  serverTimestamp,
} from 'firebase/firestore';
import { db, orgRef } from './firebase';
import type { LockJobOp } from '@/data/access-control';

/** User-editable lock fields. The lock is still keyed/identified by its MAC; this
 * is only the friendly display name shown across the UI. */
export type LockEdits = {
  name: string;
};

/** Set a lock's friendly name. Writes straight to locks/{mac} — no gateway round
 * trip, since the name is UI metadata, not lock hardware state. */
export async function updateLock(lockId: string, edits: LockEdits): Promise<void> {
  await updateDoc(doc(orgRef(), 'locks', lockId), { ...edits });
}

/**
 * Request adoption of a discovered (unadopted) lock. The client only stamps the
 * `adoptRequested` marker; a Cloud Function turns it into an `adopt` job, a nearby
 * gateway runs the TTLock become-admin flow and reports the credentials, and the
 * lock flips to `adopted` over the live snapshot (see functions/src/adopt.ts).
 * A lock's doc id is its MAC.
 */
export async function adoptLock(mac: string): Promise<void> {
  await setDoc(doc(orgRef(), 'locks', mac), { adoptRequested: serverTimestamp() }, { merge: true });
}

/**
 * Add a static lock — a coded padlock or any lock with no electronics. It has no
 * MAC, gateway, or on-lock provisioning: codes assigned to it are recorded on the
 * access-code doc and broadcast (Slack, /codes), never pushed to a device — the
 * admin sets the combination by hand. `static: true` is what every provisioning
 * path checks (applyToLocks and its MCP twin) to withhold desired-state writes,
 * so no ops or lockState ever exist for it. `mac: ''` keeps MAC-keyed lookups
 * (topbar search, nearby scan) from tripping on a lock without one.
 */
export async function createStaticLock(name: string): Promise<string> {
  const ref = doc(collection(orgRef(), 'locks'));
  await setDoc(ref, {
    id: ref.id,
    name: name.trim(),
    static: true,
    mac: '',
    createdAt: serverTimestamp(),
  });
  return ref.id;
}

/**
 * Soft delete: hide the lock but keep everything (name, zones, desired credentials,
 * logs). It drops back to the unadopted pool, so once the physical lock is factory
 * reset it shows up under Unadopted again and adopting it restores it as it was
 * (the backend clears `deletedAt` on adoption and exempts it from the unadopted
 * prune). `settingMode: false` keeps it out of the adopt list until a gateway
 * actually hears it advertising setting mode.
 */
export async function softDeleteLock(lockId: string): Promise<void> {
  await updateDoc(doc(orgRef(), 'locks', lockId), {
    deletedAt: serverTimestamp(),
    adopted: false,
    settingMode: false,
  });
}

/**
 * Hard delete: remove the lock and every reference to it. The client can only
 * reach the control plane — the lock doc, plus its id in zones / codes / cards /
 * passage schedules and any fingerprints enrolled on it; the purgeOnLockDelete
 * Cloud Function then removes lockState (ops + attempts), secrets, request
 * subcollections and access logs. Also how static locks are deleted.
 */
export async function hardDeleteLock(lockId: string): Promise<void> {
  const refsIn = (name: string) =>
    getDocs(query(collection(orgRef(), name), where('lockIds', 'array-contains', lockId)));
  const [fingerprints, ...holders] = await Promise.all([
    getDocs(query(collection(orgRef(), 'fingerprints'), where('lockId', '==', lockId))),
    ...['zones', 'accessCodes', 'accessCards', 'passageSchedules'].map(refsIn),
  ]);
  // ponytail: one batch = 500 writes max; chunk if a lock is ever named by that many docs
  const batch = writeBatch(db);
  for (const snap of holders) snap.forEach((d) => batch.update(d.ref, { lockIds: arrayRemove(lockId) }));
  fingerprints.forEach((f) => batch.delete(f.ref));
  batch.delete(doc(orgRef(), 'locks', lockId));
  await batch.commit();
}

/**
 * Request a remote unlock. The client only stamps the `unlockRequested` marker; a
 * Cloud Function turns it into a one-shot `unlock` job, a nearby gateway runs the
 * TTLock unlock op, and the result streams back on lockState (see
 * functions/src/unlock.ts). A lock's doc id is its MAC.
 */
export async function unlockLock(lockId: string): Promise<void> {
  await updateDoc(doc(orgRef(), 'locks', lockId), { unlockRequested: serverTimestamp() });
}

/**
 * Request a battery reading. The client only stamps the `batteryRequested` marker;
 * a Cloud Function queues a one-shot `read_battery` job, a nearby gateway samples
 * the lock, and the fresh `battery` level arrives back on the lock doc over the
 * live snapshot (see functions/src/battery.ts). A lock's doc id is its MAC.
 */
export async function syncLockBattery(lockId: string): Promise<void> {
  await updateDoc(doc(orgRef(), 'locks', lockId), { batteryRequested: serverTimestamp() });
}

/**
 * Request a fresh IC-card list. The client only stamps the `listCardsRequested`
 * marker; a Cloud Function queues a one-shot `list_ic_cards` job, a nearby
 * gateway paginates the lock's card list over BLE, and the result arrives back
 * on the lock doc over the live snapshot (see functions/src/cards.ts). A lock's
 * doc id is its MAC.
 */
export async function requestICCardList(lockId: string): Promise<void> {
  await updateDoc(doc(orgRef(), 'locks', lockId), { listCardsRequested: serverTimestamp() });
}

/**
 * Request a fresh pin-code list — the pin twin of requestICCardList. The client
 * only stamps the `listPasscodesRequested` marker; a Cloud Function queues a
 * one-shot `list_passcodes` job, a nearby gateway paginates the lock's
 * valid-passcode list over BLE, and the result arrives back on the lock doc over
 * the live snapshot (see functions/src/passcodes.ts). A lock's doc id is its MAC.
 */
export async function requestPinCodeList(lockId: string): Promise<void> {
  await updateDoc(doc(orgRef(), 'locks', lockId), { listPasscodesRequested: serverTimestamp() });
}

/**
 * Ask the lock what passage windows it actually holds. Stamps
 * `passageReadRequested`; a Cloud Function queues a one-shot `read_passage_mode`
 * job and /jobs/report writes the answer (plus the raw response hex) onto
 * locks/{mac}.passageActual (see functions/src/passageread.ts). This is the
 * diagnostic read — settings.passageWindows is only what we last SENT.
 */
export async function requestPassageRead(lockId: string): Promise<void> {
  await updateDoc(doc(orgRef(), 'locks', lockId), { passageReadRequested: serverTimestamp() });
}

/**
 * Pull the lock's unread access records. Stamps `accessLogsRequested`; a Cloud
 * Function queues a one-shot `read_access_logs` job and /jobs/report writes the
 * records into `logs/` (see functions/src/accesslogs.ts).
 */
export async function requestAccessLogs(lockId: string): Promise<void> {
  await updateDoc(doc(orgRef(), 'locks', lockId), { accessLogsRequested: serverTimestamp() });
}

/**
 * Wipe & re-provision: clear every passcode and IC card off the lock, then let
 * the reconciler re-add everything still desired. The client only stamps the
 * `clearCredentialsRequested` marker; a Cloud Function queues a one-shot
 * `clear_credentials` job, a nearby gateway runs the TTLock clear-all commands,
 * and the report path empties `actual` so the next reconcile rebuilds the lock
 * from intent (see functions/src/clear.ts). A lock's doc id is its MAC.
 */
export async function requestClearCredentials(lockId: string): Promise<void> {
  await updateDoc(doc(orgRef(), 'locks', lockId), { clearCredentialsRequested: serverTimestamp() });
}

/** A lock-setting write the UI can request. `value` is the gateway op's payload:
 *  - set_auto_lock    seconds, "0" disables ("30", "300", …)
 *  - set_passage_mode "1" (on) / "0" (off)
 *  - set_sound        volume "0".."5" ("0" mutes)
 *  - set_switch       one char per switch, each '1'/'0':
 *                     [privacyLock][resetButton][passageAutoUnlock?] (e.g. "101").
 *                     The lock sets them in one frame and only the positions PRESENT
 *                     are changed, so always send every position up to the last one
 *                     being changed — never just the third.
 *  - set_lamp         keypad backlight on-duration in seconds
 *  - set_sensitivity  touch-keypad sensitivity level "0".."255"
 *  - set_param        PARAMETER_MANAGE write "id:b0[,b1…]" decimal — see LOCK_PARAMS */
export type LockSettingAction =
  | 'read_features'
  | 'set_auto_lock'
  | 'set_passage_mode'
  | 'set_sound'
  | 'set_switch'
  | 'set_lamp'
  | 'set_sensitivity'
  | 'set_param';

/** Known PARAMETER_MANAGE (0x91) parameter ids. The lock exposes a whole bus of
 * these; these are the ones whose payload we've decoded from the SDK. */
export const LOCK_PARAMS = {
  /** Failed-attempt lockout: [attempts, credential mask, seconds hi, seconds lo]. Feature 93. */
  lockout: 3,
  /** One byte = seconds x 10. Shorter = the lock is discoverable sooner, at a
   * battery cost. Requires lock feature bit 97. */
  advertisingInterval: 4,
} as const;

/** TTLock uses mask 0 to disable lockout; 1=fingerprint, 2=card, 4=passcode. */
export function lockoutValue(enabled: boolean, attempts: number, minutes: number, modes = 7): string {
  if (!enabled) return `${LOCK_PARAMS.lockout}:0,0,0,0`;
  if (
    !Number.isInteger(attempts) || attempts < 1 || attempts > 50 ||
    !Number.isInteger(minutes) || minutes < 1 || minutes > 15 ||
    !Number.isInteger(modes) || modes < 1 || modes > 7
  ) {
    throw new Error('Lockout requires 1–50 attempts and 1–15 whole minutes.');
  }
  const seconds = minutes * 60;
  return `${LOCK_PARAMS.lockout}:${attempts},${modes},${seconds >> 8},${seconds & 255}`;
}

/** Decode only confirmed parameter bytes; absent/malformed data is unknown, not off. */
export function parseLockout(value: string | undefined) {
  if (!value || !/^\d+,\d+,\d+,\d+$/.test(value)) return null;
  const bytes = value.split(',').map(Number);
  if (bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) return null;
  const [attempts = 0, modes = 0, hi = 0, lo = 0] = bytes;
  if (modes > 7) return null;
  return { enabled: modes !== 0, attempts, modes, minutes: ((hi << 8) | lo) / 60 };
}

/** Build the `set_param` value for the BLE advertising interval. */
export function advertisingIntervalValue(seconds: number): string {
  const tenths = Math.round(seconds * 10);
  return `${LOCK_PARAMS.advertisingInterval}:${Math.min(255, Math.max(1, tenths))}`;
}

/**
 * Apply a lock behaviour setting. The client can't write lockState, so it drops a
 * request at locks/{mac}/settingsRequests/{autoId}; a Cloud Function queues the
 * matching one-shot gateway op, and the confirmed value streams back on
 * locks/{mac}.settings (see functions/src/settings.ts). A lock's doc id is its MAC.
 */
export async function applyLockSetting(
  lockId: string,
  action: LockSettingAction,
  value: string,
  requestedBy: string,
): Promise<void> {
  await addDoc(collection(orgRef(), 'locks', lockId, 'settingsRequests'), {
    action,
    value,
    requestedBy: requestedBy || 'admin',
    requestedAt: serverTimestamp(),
  });
}

/**
 * Manually cancel a stuck reconciliation op. The client can't write lockState, so
 * it drops a request at locks/{mac}/opCancels/{autoId}; a Cloud Function forces
 * the op to a cancelled park, revokes the credential intent that keeps re-creating
 * it, and reports the failure to the originating user/admin + booking (see
 * functions/src/cancel.ts). A lock's doc id is its MAC.
 */
/**
 * Retry a parked or cancelled op immediately. The inverse of cancelLockOp: drops
 * a request at locks/{mac}/opRetries/{autoId}; a Cloud Function resurrects the op
 * (pending, fresh attempt budget, park cooldown cleared) and — for a cancelled
 * ensure — re-asserts the credential intent the cancellation revoked (see
 * functions/src/retry.ts). The op is claimable on the next gateway poll.
 */
export async function retryLockOp(
  lockId: string,
  opId: string,
  requestedBy: string,
): Promise<void> {
  await addDoc(collection(orgRef(), 'locks', lockId, 'opRetries'), {
    opId,
    requestedBy: requestedBy || 'admin',
    requestedAt: serverTimestamp(),
  });
}

export async function cancelLockOp(
  lockId: string,
  op: Pick<LockJobOp, 'opId' | 'credId' | 'action'>,
  requestedBy: string,
  reason?: string,
): Promise<void> {
  await addDoc(collection(orgRef(), 'locks', lockId, 'opCancels'), {
    opId: op.opId,
    credId: op.credId,
    action: op.action,
    reason: reason?.trim() ? reason.trim() : null,
    requestedBy: requestedBy || 'admin',
    requestedAt: serverTimestamp(),
  });
}
