import { FieldValue, Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { currentOrg, db } from './config.js';
import { wakeCandidates, wakeGateways } from './mqtt.js';
import { type LockState, type Op, UNLOCK_OP_ID, UNLOCK_CRED_ID } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Remote unlock.
//
// The admin UI requests an unlock by stamping `unlockRequested` (a server
// timestamp) on locks/{mac}, exactly like the adopt marker. This trigger
// turns that request into a claimable job: a single
// one-shot `unlock` op on lockState/{mac}. A nearby gateway claims it through
// the normal claim/lease path, runs the TTLock unlock op, and reports the
// outcome — at which point /jobs/report marks the op done (it records no
// credential state; an unlock changes neither desired nor actual).
//
// Unlike adopt (which only ever runs on an unadopted lock), unlock targets a
// fully adopted lock, so it must coexist with the credential reconciler. We
// therefore APPEND the op to whatever job is on lockState rather than replacing
// it, and the reconciler preserves a pending unlock op across re-diffs (see
// reconcile.ts). lockId == MAC throughout. Idempotent: a re-fired marker that
// already has a pending unlock op queued is a no-op.
// ─────────────────────────────────────────────────────────────────────────────

function unlockOp(mac: string): Op {
  return {
    opId: UNLOCK_OP_ID,
    credId: UNLOCK_CRED_ID,
    action: 'unlock',
    payload: null,
    ttlockId: mac,
    state: 'pending',
    attempts: 0,
    lastError: null,
    result: null,
  };
}

export async function handleUnlockRequest(
  mac: string,
  before: DocumentData | undefined,
  after: DocumentData | undefined,
): Promise<void> {
  if (!after) return; // doc deleted
  if (after.adopted === false) return; // can't unlock a lock we don't hold admin creds for

  const req = after.unlockRequested;
  const prev = before?.unlockRequested;
  const requested =
    req instanceof Timestamp && !(prev instanceof Timestamp && prev.isEqual(req));
  if (!requested) return;

  const stateRef = db.doc(`lockState/${mac}`);
  const targets = await db.runTransaction(async (t) => {
    const snap = await t.get(stateRef);
    const state = snap.data() as LockState | undefined;
    const existing = state?.ops ?? [];
    // A redelivery after the first attempt completed must not reopen the lock.
    if (state?.lastUnlockRequest && state.lastUnlockRequest.toMillis() >= req.toMillis()) return;

    // Already a pending unlock queued → the marker re-fired; no-op.
    if (existing.some((o) => o.action === 'unlock' && o.state === 'pending')) {
      t.set(stateRef, { lastUnlockRequest: req }, { merge: true });
      return;
    }

    // Carry any other still-pending ops (e.g. a credential job that hasn't been
    // claimed yet) so queuing the unlock doesn't drop them; drop settled ops.
    const ops: Op[] = [...existing.filter((o) => o.state !== 'done'), unlockOp(mac)];

    // A job that's mid-flight (claimed / leased) keeps its lease — the unlock op
    // rides along and, since it stays pending at report time, the job is simply
    // re-claimed and the unlock runs on the next pass. An idle / settled lock gets
    // a fresh, immediately-claimable job.
    const touched = (state?.attempt ?? 0) > 0 || state?.lockedBy != null;
    const inFlight = state?.status === 'pending' && touched;

    if (inFlight) {
      t.set(
        stateRef,
        { lockId: mac, ops, lastUnlockRequest: req, updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
      return wakeCandidates(state, { ...state, ops }, Date.now());
    } else {
      const job = {
        lockId: mac,
        status: 'pending' as const,
        availableAt: Timestamp.now(),
        attempt: 0,
        lockedBy: null,
        ops,
        alertState: state?.alertState ?? 'ok',
        lastUnlockRequest: req,
      };
      t.set(stateRef, { ...job, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return wakeCandidates(state, { ...state, ...job }, Date.now());
    }
  });

  // Publish only after commit. Avoid waiting on a second Firestore trigger.
  if (targets?.length) await wakeGateways(currentOrg(), targets);
}
