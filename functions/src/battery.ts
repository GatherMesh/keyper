import { FieldValue, Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { db, CONFIG, orgTz } from './config.js';
import { localDate } from './timezone.js';
import {
  type BatteryReading,
  type LockState,
  type Op,
  READ_BATTERY_OP_ID,
  READ_BATTERY_CRED_ID,
} from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Battery read.
//
// The admin UI requests a reading by stamping `batteryRequested` on locks/{mac};
// the daily sweep does the same for every adopted lock. Either way we queue a
// one-shot `read_battery` op on lockState/{mac}: a nearby gateway claims it,
// samples the lock's battery over BLE, and reports a percentage, which
// /jobs/report writes onto locks/{mac}.battery.
//
// Same coexistence model as unlock (see unlock.ts): the op is APPENDED to any job
// already on lockState (the reconciler preserves a pending one-shot op across
// re-diffs), and a re-fired request that already has a pending read queued is a
// no-op. lockId == MAC throughout.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Append a fresh reading to a lock's battery history, oldest-first, capped to
 * CONFIG.BATTERY_HISTORY_MAX. Pure so the report path can compute the next array
 * from the doc's current value and write it back under merge. A reading taken at
 * the exact same instant as the last one replaces it (re-delivered report safety).
 */
export function appendReading(
  history: BatteryReading[] | undefined,
  level: number,
  at: Timestamp,
): BatteryReading[] {
  const prev = (history ?? []).filter(
    (r) => r && typeof r.level === 'number' && r.at instanceof Timestamp,
  );
  const last = prev[prev.length - 1];
  const deduped = last && last.at.isEqual(at) ? prev.slice(0, -1) : prev;
  const next = [...deduped, { at, level }];
  return next.length > CONFIG.BATTERY_HISTORY_MAX
    ? next.slice(next.length - CONFIG.BATTERY_HISTORY_MAX)
    : next;
}

function batteryOp(mac: string): Op {
  return {
    opId: READ_BATTERY_OP_ID,
    credId: READ_BATTERY_CRED_ID,
    action: 'read_battery',
    payload: null,
    ttlockId: mac,
    state: 'pending',
    attempts: 0,
    lastError: null,
    result: null,
  };
}

/** Queue (or coalesce) a one-shot read_battery op on lockState/{mac}. */
async function queueBatteryOp(mac: string): Promise<void> {
  const stateRef = db.doc(`lockState/${mac}`);
  await db.runTransaction(async (t) => {
    const snap = await t.get(stateRef);
    const state = snap.data() as LockState | undefined;
    const existing = state?.ops ?? [];

    // Already a pending battery read queued → no-op (re-fired request / sweep overlap).
    if (existing.some((o) => o.action === 'read_battery' && o.state === 'pending')) return;

    // Carry other still-pending ops (e.g. an unclaimed credential job) so we don't
    // drop them; done ops fall away; parked ops are KEPT so their retry cooldown survives (see reconcile.ts).
    const ops: Op[] = [...existing.filter((o) => o.state !== 'done'), batteryOp(mac)];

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

/** Firestore trigger: a `batteryRequested` marker on an adopted lock → queue a read. */
export async function handleBatteryRequest(
  mac: string,
  before: DocumentData | undefined,
  after: DocumentData | undefined,
): Promise<void> {
  if (!after) return; // doc deleted
  if (after.adopted === false) return; // unadopted: no admin creds to drive the lock

  const req = after.batteryRequested;
  const prev = before?.batteryRequested;
  const requested =
    req instanceof Timestamp && !(prev instanceof Timestamp && prev.isEqual(req));
  if (!requested) return;

  await queueBatteryOp(mac);
  console.info(`[battery] queued read_battery job for ${mac}`);
}

/**
 * Daily battery sweep (scheduled 03:00). Queues a read for every adopted lock so
 * the fleet's battery levels stay current without anyone pressing a button. Only
 * genuinely-adopted locks are targeted (adopted === true): unadopted/discovered
 * and demo-seed locks hold no admin creds and would only park a stuck job.
 */
export async function runBatterySweep(): Promise<{ queued: number; scanned: number }> {
  const locks = await db.collection('locks').get();
  let queued = 0;
  for (const doc of locks.docs) {
    if (doc.data()?.adopted !== true) continue;
    await queueBatteryOp(doc.id);
    queued++;
  }
  return { queued, scanned: locks.size };
}

/** Run once per local day at/after 03:00, including zones that skip that hour in spring. */
export async function runDailyBatterySweep(now = new Date()): Promise<unknown> {
  const timezone = await orgTz();
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, hour: '2-digit', hourCycle: 'h23',
  }).format(now));
  if (hour < 3) return { skipped: 'before daily sync' };
  const date = localDate(timezone, now);
  const marker = db.doc('maintenance/dailySync');
  if ((await marker.get()).get('date') === date) return { skipped: 'already synced today' };
  const result = await runBatterySweep();
  await marker.set({ date, queuedAt: FieldValue.serverTimestamp() });
  return result;
}
