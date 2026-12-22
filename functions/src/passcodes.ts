import { FieldValue, Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { db } from './config.js';
import { type LockState, type Op, LIST_PASSCODES_OP_ID, LIST_PASSCODES_CRED_ID } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// List passcodes (pin codes) — the twin of cards.ts.
//
// The admin UI requests a read by stamping `listPasscodesRequested` on
// locks/{mac}; this queues a one-shot `list_passcodes` op on lockState/{mac}: a
// nearby gateway claims it, paginates the lock's valid-passcode list over BLE
// (GET_VALID_KEYBOARD_PASSWORD), and reports each code + its on-lock type, which
// /jobs/report writes onto locks/{mac}.pinCodes.
//
// Same coexistence model as battery (see battery.ts): the op is APPENDED to any
// job already on lockState (the reconciler preserves a pending one-shot op
// across re-diffs), and a re-fired request that already has a pending read
// queued is a no-op. lockId == MAC throughout.
// ─────────────────────────────────────────────────────────────────────────────

function listPasscodesOp(mac: string): Op {
  return {
    opId: LIST_PASSCODES_OP_ID,
    credId: LIST_PASSCODES_CRED_ID,
    action: 'list_passcodes',
    payload: null,
    ttlockId: mac,
    state: 'pending',
    attempts: 0,
    lastError: null,
    result: null,
  };
}

/** Queue (or coalesce) a one-shot list_passcodes op on lockState/{mac}. */
async function queueListPasscodesOp(mac: string): Promise<void> {
  const stateRef = db.doc(`lockState/${mac}`);
  await db.runTransaction(async (t) => {
    const snap = await t.get(stateRef);
    const state = snap.data() as LockState | undefined;
    const existing = state?.ops ?? [];

    // Already a pending passcode list queued → no-op (re-fired request).
    if (existing.some((o) => o.action === 'list_passcodes' && o.state === 'pending')) return;

    // Carry other still-pending ops (e.g. an unclaimed credential job) so we don't
    // drop them; done ops fall away; parked ops are KEPT so their retry cooldown survives (see reconcile.ts).
    const ops: Op[] = [...existing.filter((o) => o.state !== 'done'), listPasscodesOp(mac)];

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

/** Firestore trigger: a `listPasscodesRequested` marker on an adopted lock → queue a read. */
export async function handleListPasscodesRequest(
  mac: string,
  before: DocumentData | undefined,
  after: DocumentData | undefined,
): Promise<void> {
  if (!after) return; // doc deleted
  if (after.adopted === false) return; // unadopted: no admin creds to drive the lock

  const req = after.listPasscodesRequested;
  const prev = before?.listPasscodesRequested;
  const requested =
    req instanceof Timestamp && !(prev instanceof Timestamp && prev.isEqual(req));
  if (!requested) return;

  await queueListPasscodesOp(mac);
  console.info(`[passcodes] queued list_passcodes job for ${mac}`);
}
