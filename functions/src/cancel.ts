import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import type { DocumentReference } from 'firebase-admin/firestore';
import { db } from './config.js';
import { type LockState } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Manual op cancellation.
//
// A stuck op (never claimed, or retrying forever) can be force-failed by an admin
// from the lock detail view. The client can't write lockState, so it drops a
// request doc at locks/{mac}/opCancels/{reqId}; this trigger turns that into a
// terminal failure and reports the error back to whatever created the op:
//
//   • Credential ops (credId `u<id>:pin|card`, `admin<id>:pin`,
//     `code<id>:r<rev>:pin`, `card<id>:r<rev>:ic`) — the op exists because the lock's `desired` still
//     wants (or wants gone) that credential. We REVOKE that intent: delete the
//     desired entry + drop the actual entry so the reconciler stops re-emitting
//     the op, and stamp the failure on the originating user/admin/access-code
//     doc (and the user's booking) so it surfaces upstream.
//
//   • One-shot ops (unlock / adopt / read_battery) — no standing intent to undo.
//     Parking the op IS the report: the UI watches the op's state and surfaces
//     the failure to whoever requested it.
//
// lockId == MAC throughout. The op is forced to `parked` with `cancelled: true`
// so the UI and audit log can tell an admin cancellation from a poison-op park.
// ─────────────────────────────────────────────────────────────────────────────

interface CancelRequest {
  opId?: string;
  credId?: string;
  reason?: string | null;
  requestedBy?: string | null;
}

/** Which principal a credential op was provisioned for, parsed from its credId. */
function principalFromCredId(
  credId: string,
): { col: 'users' | 'admins' | 'accessCodes' | 'accessCards'; id: string } | null {
  const admin = credId.match(/^admin(.+):pin$/);
  if (admin) return { col: 'admins', id: admin[1]! };
  // Standalone access codes/cards carry a revision suffix (see services/provisioning.ts).
  const code = credId.match(/^code(.+):r\d+:pin$/);
  if (code) return { col: 'accessCodes', id: code[1]! };
  const card = credId.match(/^card(.+):r\d+:ic$/);
  if (card) return { col: 'accessCards', id: card[1]! };
  const user = credId.match(/^u(.+):(?:pin|card)$/);
  if (user) return { col: 'users', id: user[1]! };
  return null;
}

export async function handleCancelRequest(
  mac: string,
  reqRef: DocumentReference,
  req: CancelRequest | undefined,
): Promise<void> {
  const opId = req?.opId;
  if (!opId) {
    await reqRef.set({ processedAt: FieldValue.serverTimestamp(), error: 'missing opId' }, { merge: true });
    return;
  }

  const by = req?.requestedBy?.trim() || 'an admin';
  const message = req?.reason?.trim() || `Cancelled by ${by}`;
  const stateRef = db.doc(`lockState/${mac}`);

  // ── 1. Force the op to a terminal cancelled state on lockState. ──
  const result = await db.runTransaction(async (t) => {
    const snap = await t.get(stateRef);
    const state = snap.data() as LockState | undefined;
    const ops = (state?.ops ?? []).map((o) => ({ ...o }));
    const op = ops.find((o) => o.opId === opId);
    // Gone (already converged) or already cancelled → nothing to do.
    if (!op || op.cancelled) return null;

    const now = Timestamp.now();
    op.state = 'parked';
    op.cancelled = true;
    op.cancelledBy = by;
    op.cancelledAt = now;
    op.lastError = message;

    const credId = op.credId;
    const principal = principalFromCredId(credId);

    const updates: Record<string, unknown> = {
      ops,
      updatedAt: FieldValue.serverTimestamp(),
    };
    // Credential op: drop the actual entry too so the post-revoke reconcile sees
    // neither desired nor actual for this cred and emits no replacement op.
    if (principal) updates[`actual.credentials.${credId}`] = FieldValue.delete();

    // Recompute the job headline now that this op is terminal.
    const anyPending = ops.some((o) => o.state === 'pending');
    const anyParked = ops.some((o) => o.state === 'parked');
    updates.status = anyPending ? 'pending' : anyParked ? 'parked' : 'done';

    t.update(stateRef, updates);
    return { credId, principal, action: op.action, now };
  });

  if (!result) {
    await reqRef.set(
      { processedAt: FieldValue.serverTimestamp(), error: 'op not found or already cancelled' },
      { merge: true },
    );
    return;
  }

  const { credId, principal, action } = result;

  // ── 2. Credential op: revoke the originating intent + report the failure. ──
  if (principal) {
    // Revoke desired on THIS lock so the reconciler stops re-emitting the op;
    // bumping generation fires the reconciler to settle the lock immediately.
    await db
      .doc(`locks/${mac}`)
      .update({
        [`desired.credentials.${credId}`]: FieldValue.delete(),
        'desired.generation': FieldValue.increment(1),
      })
      .catch((e) => console.error(`[cancel] revoke desired failed for ${mac}/${credId}`, e));

    const errorRecord = {
      lockId: mac,
      credId,
      action,
      error: message,
      at: FieldValue.serverTimestamp(),
      by,
    };

    const principalRef = db.doc(`${principal.col}/${principal.id}`);
    const principalSnap = await principalRef.get().catch(() => undefined);
    const targets: DocumentReference[] = [principalRef];
    // Surface on the originating booking too, if the user belongs to one.
    const bId = principalSnap?.get('bId');
    if (typeof bId === 'string' && bId) targets.push(db.doc(`bookings/${bId}`));

    await Promise.all(
      targets.map((ref) =>
        ref
          .set({ lastProvisioningError: errorRecord }, { merge: true })
          .catch((e) => console.error(`[cancel] stamp error failed for ${ref.path}`, e)),
      ),
    );
  }

  await reqRef.set(
    { processedAt: FieldValue.serverTimestamp(), resolved: true },
    { merge: true },
  );
  console.info(`[cancel] cancelled op ${opId} on ${mac} (by ${by})`);
}
