import { FieldValue, Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { db } from './config.js';
import { type LockState, type Op, READ_PASSAGE_MODE_OP_ID, READ_PASSAGE_MODE_CRED_ID } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Read passage mode.
//
// The diagnostic read: what passage windows does the LOCK actually hold, as
// opposed to the set we last pushed (settings.passageWindows)? The admin UI
// stamps `passageReadRequested` on locks/{mac}; this queues a one-shot
// `read_passage_mode` op on lockState/{mac}, a nearby gateway runs
// CONFIGURE_PASSAGE_MODE op 1 over BLE, and /jobs/report writes the decoded
// windows plus the RAW response hex onto locks/{mac}.passageActual.
//
// The raw hex matters: the SDK's query-response success path didn't decompile, so
// the envelope ahead of the 7-byte records is inferred. The decode can be wrong;
// the bytes can't.
//
// Same coexistence model as battery (see battery.ts): the op is APPENDED to any
// job already on lockState (the reconciler preserves a pending one-shot op
// across re-diffs), and a re-fired request that already has a pending read
// queued is a no-op. lockId == MAC throughout.
// ─────────────────────────────────────────────────────────────────────────────

function readPassageModeOp(mac: string): Op {
  return {
    opId: READ_PASSAGE_MODE_OP_ID,
    credId: READ_PASSAGE_MODE_CRED_ID,
    action: 'read_passage_mode',
    payload: null,
    ttlockId: mac,
    state: 'pending',
    attempts: 0,
    lastError: null,
    result: null,
  };
}

/** Queue (or coalesce) a one-shot read_passage_mode op on lockState/{mac}. */
async function queueReadPassageModeOp(mac: string): Promise<void> {
  const stateRef = db.doc(`lockState/${mac}`);
  await db.runTransaction(async (t) => {
    const snap = await t.get(stateRef);
    const state = snap.data() as LockState | undefined;
    const existing = state?.ops ?? [];

    // Already a pending passage read queued → no-op (re-fired request).
    if (existing.some((o) => o.action === 'read_passage_mode' && o.state === 'pending')) return;

    // Carry other still-pending ops (e.g. an unclaimed credential job) so we don't
    // drop them; done ops fall away; parked ops are KEPT so their retry cooldown survives (see reconcile.ts).
    const ops: Op[] = [...existing.filter((o) => o.state !== 'done'), readPassageModeOp(mac)];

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

/** Firestore trigger: a `passageReadRequested` marker on an adopted lock → queue the read. */
export async function handleReadPassageModeRequest(
  mac: string,
  before: DocumentData | undefined,
  after: DocumentData | undefined,
): Promise<void> {
  if (!after) return; // doc deleted
  if (after.adopted === false) return; // unadopted: no admin creds to drive the lock

  const req = after.passageReadRequested;
  const prev = before?.passageReadRequested;
  const requested =
    req instanceof Timestamp && !(prev instanceof Timestamp && prev.isEqual(req));
  if (!requested) return;

  await queueReadPassageModeOp(mac);
  console.info(`[passage] queued read_passage_mode job for ${mac}`);
}
