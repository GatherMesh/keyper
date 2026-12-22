import { FieldValue, Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { db } from './config.js';
import { type LockState, type Op, LIST_IC_CARDS_OP_ID, LIST_IC_CARDS_CRED_ID } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// List IC cards.
//
// The admin UI requests a read by stamping `listCardsRequested` on locks/{mac};
// this queues a one-shot `list_ic_cards` op on lockState/{mac}: a nearby gateway
// claims it, paginates the lock's IC-card list over BLE, and reports the card
// numbers, which /jobs/report writes onto locks/{mac}.icCards.
//
// Same coexistence model as battery (see battery.ts): the op is APPENDED to any
// job already on lockState (the reconciler preserves a pending one-shot op
// across re-diffs), and a re-fired request that already has a pending read
// queued is a no-op. lockId == MAC throughout.
// ─────────────────────────────────────────────────────────────────────────────

function listICCardsOp(mac: string): Op {
  return {
    opId: LIST_IC_CARDS_OP_ID,
    credId: LIST_IC_CARDS_CRED_ID,
    action: 'list_ic_cards',
    payload: null,
    ttlockId: mac,
    state: 'pending',
    attempts: 0,
    lastError: null,
    result: null,
  };
}

/** Queue (or coalesce) a one-shot list_ic_cards op on lockState/{mac}. */
async function queueListICCardsOp(mac: string): Promise<void> {
  const stateRef = db.doc(`lockState/${mac}`);
  await db.runTransaction(async (t) => {
    const snap = await t.get(stateRef);
    const state = snap.data() as LockState | undefined;
    const existing = state?.ops ?? [];

    // Already a pending card list queued → no-op (re-fired request).
    if (existing.some((o) => o.action === 'list_ic_cards' && o.state === 'pending')) return;

    // Carry other still-pending ops (e.g. an unclaimed credential job) so we don't
    // drop them; done ops fall away; parked ops are KEPT so their retry cooldown survives (see reconcile.ts).
    const ops: Op[] = [...existing.filter((o) => o.state !== 'done'), listICCardsOp(mac)];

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

/** Firestore trigger: a `listCardsRequested` marker on an adopted lock → queue a read. */
export async function handleListICCardsRequest(
  mac: string,
  before: DocumentData | undefined,
  after: DocumentData | undefined,
): Promise<void> {
  if (!after) return; // doc deleted
  if (after.adopted === false) return; // unadopted: no admin creds to drive the lock

  const req = after.listCardsRequested;
  const prev = before?.listCardsRequested;
  const requested =
    req instanceof Timestamp && !(prev instanceof Timestamp && prev.isEqual(req));
  if (!requested) return;

  await queueListICCardsOp(mac);
  console.info(`[cards] queued list_ic_cards job for ${mac}`);
}
