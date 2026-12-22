import { FieldValue, Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { db } from './config.js';
import { type LockState, type Op, ADOPT_OP_ID, ADOPT_CRED_ID } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Adoption.
//
// A discovered (unadopted) lock has a doc but no admin credentials. The admin UI
// requests adoption by stamping `adoptRequested` (a server timestamp — the
// standard request-marker pattern). This trigger turns that request into a
// claimable job: a single `adopt` op on lockState/{mac}. A nearby gateway claims
// it through the normal claim/lease path, runs the TTLock become-admin flow, and
// reports the credentials back — at which point /jobs/report stores them in
// lockSecrets/{mac} and flips the lock to `adopted` (clearing this marker).
//
// lockId == MAC throughout. Idempotent: a lock that's already adopted, or already
// has an adopt job in flight, is left alone.
// ─────────────────────────────────────────────────────────────────────────────

function adoptOp(mac: string): Op {
  return {
    opId: ADOPT_OP_ID,
    credId: ADOPT_CRED_ID,
    action: 'adopt',
    payload: null,
    ttlockId: mac,
    state: 'pending',
    attempts: 0,
    lastError: null,
    result: null,
  };
}

export async function handleAdoptRequest(
  mac: string,
  before: DocumentData | undefined,
  after: DocumentData | undefined,
): Promise<void> {
  if (!after) return; // doc deleted
  if (after.adopted === true) return; // already adopted — nothing to do

  const req = after.adoptRequested;
  const prev = before?.adoptRequested;
  const requested =
    req instanceof Timestamp && !(prev instanceof Timestamp && prev.isEqual(req));
  if (!requested) return;

  const stateRef = db.doc(`lockState/${mac}`);
  await db.runTransaction(async (t) => {
    const snap = await t.get(stateRef);
    const state = snap.data() as LockState | undefined;

    // Don't disturb a job that's mid-flight (claimed / leased) — same guard as the
    // reconciler. A fresh adopt request is caught after the current job finishes.
    const touched = (state?.attempt ?? 0) > 0 || state?.lockedBy != null;
    if (state?.status === 'pending' && touched) return;

    // Already have a pending adopt op queued → no-op (the marker re-fired).
    const hasAdopt =
      state?.status === 'pending' &&
      (state.ops ?? []).some((o) => o.action === 'adopt' && o.state === 'pending');
    if (hasAdopt) return;

    t.set(
      stateRef,
      {
        lockId: mac,
        status: 'pending',
        availableAt: Timestamp.now(), // claimable immediately
        attempt: 0,
        lockedBy: null,
        ops: [adoptOp(mac)],
        alertState: state?.alertState ?? 'ok',
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  });

  console.info(`[adopt] queued adopt job for ${mac}`);
}
