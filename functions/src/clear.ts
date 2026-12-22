import { FieldValue, Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { db } from './config.js';
import {
  type LockState,
  type Op,
  CLEAR_CREDENTIALS_OP_ID,
  CLEAR_CREDENTIALS_CRED_ID,
} from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Clear credentials (wipe & re-provision).
//
// The admin UI requests a wipe by stamping `clearCredentialsRequested` on
// locks/{mac}; this queues a one-shot `clear_credentials` op on lockState/{mac}:
// a nearby gateway runs the TTLock clear-all commands (every keyboard passcode +
// every IC card, in one op), and on success /jobs/report empties
// actual.credentials. The post-report reconcile then sees everything desired as
// missing and re-emits the ensure ops — "re-add everything" falls out of the
// normal diff, no special re-provision path.
//
// This is the recovery hammer for a lock whose real contents have drifted from
// `actual` (phantom entries with lapsed windows, codes added by hand via the
// TTLock app, a half-failed clear): the wipe makes the lock empty — a state
// `actual` now correctly records — and reconciliation rebuilds from intent.
//
// Same coexistence model as battery/cards (see battery.ts): the op is APPENDED
// to any job already on lockState, and a re-fired request that already has a
// pending clear queued is a no-op. lockId == MAC throughout.
// ─────────────────────────────────────────────────────────────────────────────

function clearCredentialsOp(mac: string): Op {
  return {
    opId: CLEAR_CREDENTIALS_OP_ID,
    credId: CLEAR_CREDENTIALS_CRED_ID,
    action: 'clear_credentials',
    payload: null,
    ttlockId: mac,
    state: 'pending',
    attempts: 0,
    lastError: null,
    result: null,
  };
}

/** Queue (or coalesce) a one-shot clear_credentials op on lockState/{mac}. */
async function queueClearCredentialsOp(mac: string): Promise<void> {
  const stateRef = db.doc(`lockState/${mac}`);
  await db.runTransaction(async (t) => {
    const snap = await t.get(stateRef);
    const state = snap.data() as LockState | undefined;
    const existing = state?.ops ?? [];

    // Already a pending clear queued → no-op (re-fired request).
    if (existing.some((o) => o.action === 'clear_credentials' && o.state === 'pending')) return;

    // Carry other still-pending ops so we don't drop them; done ops fall away; parked ops are KEPT so their retry cooldown survives (see reconcile.ts).
    // Pending ensures riding ahead of the clear are harmless: whatever they add,
    // the clear wipes, and the post-report reconcile re-adds.
    const ops: Op[] = [...existing.filter((o) => o.state !== 'done'), clearCredentialsOp(mac)];

    // Ride along on a mid-flight job (keep its lease) or open a fresh claimable one.
    const touched = (state?.attempt ?? 0) > 0 || state?.lockedBy != null;
    const inFlight = state?.status === 'pending' && touched;

    if (inFlight) {
      t.set(
        stateRef,
        { lockId: mac, ops, updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
    } else {
      t.set(
        stateRef,
        {
          lockId: mac,
          status: 'pending',
          availableAt: Timestamp.now(), // claimable immediately
          attempt: 0,
          lockedBy: null,
          ops,
          alertState: state?.alertState ?? 'ok',
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }
  });
}

/** Firestore trigger: a `clearCredentialsRequested` marker on an adopted lock → queue a wipe. */
export async function handleClearCredentialsRequest(
  mac: string,
  before: DocumentData | undefined,
  after: DocumentData | undefined,
): Promise<void> {
  if (!after) return; // doc deleted
  if (after.adopted === false) return; // unadopted: no admin creds to drive the lock

  const req = after.clearCredentialsRequested;
  const prev = before?.clearCredentialsRequested;
  const requested =
    req instanceof Timestamp && !(prev instanceof Timestamp && prev.isEqual(req));
  if (!requested) return;

  await queueClearCredentialsOp(mac);
  console.info(`[clear] queued clear_credentials job for ${mac}`);
}
