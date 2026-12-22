import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import type { DocumentReference } from 'firebase-admin/firestore';
import { db } from './config.js';
import { credTypeFromAction, isEnsure, type LockState, type Op } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Manual op retry — the undo of cancel.ts, and the escape hatch from a park.
//
// A parked op (poison, status-0 rejection, or an admin cancellation) normally
// waits out its cooldown — or, if cancelled, never runs again. This lets an admin
// retry it NOW from the lock detail view. The client can't write lockState, so it
// drops a request doc at locks/{mac}/opRetries/{reqId}; this trigger resurrects
// the op in place: state back to pending, attempt budget reset, park/cancel
// markers cleared, and the job made claimable immediately (next gateway poll).
//
// A CANCELLED ensure op needs one more step: cancel.ts revoked the originating
// intent (deleted the desired entry) so the reconciler would stop re-emitting it.
// Retrying re-asserts that intent, rebuilt from the op's own payload — otherwise
// the resurrected op would run once and the next reconcile would remove the
// credential again as an orphan.
//
// lockId == MAC throughout.
// ─────────────────────────────────────────────────────────────────────────────

interface RetryRequest {
  opId?: string;
  requestedBy?: string | null;
}

export async function handleRetryRequest(
  mac: string,
  reqRef: DocumentReference,
  req: RetryRequest | undefined,
): Promise<void> {
  const opId = req?.opId;
  if (!opId) {
    await reqRef.set({ processedAt: FieldValue.serverTimestamp(), error: 'missing opId' }, { merge: true });
    return;
  }
  const by = req?.requestedBy?.trim() || 'an admin';
  const stateRef = db.doc(`lockState/${mac}`);

  // ── 1. Resurrect the op on lockState. ──
  const result = await db.runTransaction(async (t) => {
    const snap = await t.get(stateRef);
    const state = snap.data() as LockState | undefined;
    const ops: Op[] = (state?.ops ?? []).map((o) => ({ ...o }));
    const op = ops.find((o) => o.opId === opId);
    if (!op || op.state !== 'parked') return null; // gone or already running — nothing to do

    const wasCancelled = op.cancelled === true;
    op.state = 'pending';
    op.attempts = 0;
    op.lastError = null;
    // ops is rewritten whole (it's an array), so clearing markers = dropping keys.
    delete op.parkedAt;
    delete op.cancelled;
    delete op.cancelledBy;
    delete op.cancelledAt;

    const updates: Record<string, unknown> = {
      ops,
      status: 'pending',
      updatedAt: FieldValue.serverTimestamp(),
    };
    // Claimable immediately — but never stomp a live lease; a leased job is
    // already with a gateway and this op rides the next claim instead.
    if (state?.lockedBy == null) {
      updates.availableAt = Timestamp.now();
      updates.attempt = 0;
    }
    t.update(stateRef, updates);
    return { op: { ...op }, wasCancelled };
  });

  if (!result) {
    await reqRef.set(
      { processedAt: FieldValue.serverTimestamp(), error: 'op not found or not parked' },
      { merge: true },
    );
    return;
  }

  // ── 2. Cancelled ensure: re-assert the intent cancel.ts revoked, rebuilt from
  //       the op's own payload (the desired entry is gone — the op is the only
  //       place the value/window survive). A plain parked op skips this: its
  //       intent was never touched. Restore triggers the reconciler (locks write),
  //       whose re-diff regenerates the same ensure — harmless either way.
  const { op, wasCancelled } = result;
  if (wasCancelled && isEnsure(op.action) && op.payload?.value !== undefined) {
    const type = credTypeFromAction(op.action);
    await db
      .doc(`locks/${mac}`)
      .update({
        [`desired.credentials.${op.credId}`]: {
          type,
          value: type === 'ic_card' ? Number(op.payload.value) : String(op.payload.value),
          validFrom: op.payload.validFrom ?? null,
          validTo: op.payload.validTo ?? null,
          cycle: op.payload.cycle ?? null,
          present: true,
        },
        'desired.generation': FieldValue.increment(1),
      })
      .catch((e) => console.error(`[retry] restore desired failed for ${mac}/${op.credId}`, e));
  }

  await reqRef.set({ processedAt: FieldValue.serverTimestamp(), resolved: true }, { merge: true });
  console.info(`[retry] resurrected op ${opId} on ${mac} (by ${by})`);
}
