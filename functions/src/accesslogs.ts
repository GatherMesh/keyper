import { FieldValue, Timestamp, type DocumentData, type Transaction } from 'firebase-admin/firestore';
import { db } from './config.js';
import { type LockState, type Op, READ_ACCESS_LOGS_OP_ID, READ_ACCESS_LOGS_CRED_ID } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Access logs.
//
// The admin UI requests a pull by stamping `accessLogsRequested` on locks/{mac};
// the hourly scheduler does the same for every adopted lock when the org's
// `config/accessLogs.intervalHours` says it's due. Either way we queue a one-shot
// `read_access_logs` op on lockState/{mac}: a nearby gateway asks the lock for
// every operation record it hasn't handed out yet (GET_OPERATE_LOG 0x25 with
// sequence 0xffff — the LOCK keeps the "since last fetch" cursor), and
// /jobs/report writes each record into the org's `logs` collection.
//
// Same coexistence model as battery (see battery.ts). lockId == MAC throughout.
// ─────────────────────────────────────────────────────────────────────────────

function accessLogsOp(mac: string): Op {
  return {
    opId: READ_ACCESS_LOGS_OP_ID,
    credId: READ_ACCESS_LOGS_CRED_ID,
    action: 'read_access_logs',
    payload: null,
    ttlockId: mac,
    state: 'pending',
    attempts: 0,
    lastError: null,
    result: null,
  };
}

/** Queue (or coalesce) a one-shot read_access_logs op on lockState/{mac}. */
export async function queueAccessLogsOp(mac: string): Promise<void> {
  const stateRef = db.doc(`lockState/${mac}`);
  await db.runTransaction(async (t) => {
    const snap = await t.get(stateRef);
    const state = snap.data() as LockState | undefined;
    const existing = state?.ops ?? [];

    if (existing.some((o) => o.action === 'read_access_logs' && o.state === 'pending')) return;

    const ops: Op[] = [...existing.filter((o) => o.state !== 'done'), accessLogsOp(mac)];

    const touched = (state?.attempt ?? 0) > 0 || state?.lockedBy != null;
    const inFlight = state?.status === 'pending' && touched;

    if (inFlight) {
      t.set(stateRef, { lockId: mac, ops, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    } else {
      t.set(
        stateRef,
        {
          lockId: mac,
          status: 'pending',
          availableAt: Timestamp.now(),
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

/** Firestore trigger: an `accessLogsRequested` marker on an adopted lock → queue a pull. */
export async function handleAccessLogsRequest(
  mac: string,
  before: DocumentData | undefined,
  after: DocumentData | undefined,
): Promise<void> {
  if (!after) return;
  if (after.adopted === false) return;

  const req = after.accessLogsRequested;
  const prev = before?.accessLogsRequested;
  const requested = req instanceof Timestamp && !(prev instanceof Timestamp && prev.isEqual(req));
  if (!requested) return;

  await queueAccessLogsOp(mac);
  console.info(`[accesslogs] queued read_access_logs job for ${mac}`);
}

/**
 * Hourly scheduler body. `config/accessLogs` = { intervalHours: number (0 = off),
 * lastSweepAt }. When a full interval has elapsed since the last sweep, queue a
 * pull on every adopted lock and stamp lastSweepAt.
 */
export async function runAccessLogsSweep(): Promise<{ queued: number } | 'skipped'> {
  const cfgRef = db.doc('config/accessLogs');
  const cfg = (await cfgRef.get()).data() ?? {};
  const hours = typeof cfg.intervalHours === 'number' ? cfg.intervalHours : 0;
  if (hours <= 0) return 'skipped';
  const last = cfg.lastSweepAt instanceof Timestamp ? cfg.lastSweepAt.toMillis() : 0;
  // 5-minute slack so a scheduler tick landing a few seconds early still fires.
  if (Date.now() - last < hours * 3_600_000 - 300_000) return 'skipped';

  const locks = await db.collection('locks').get();
  let queued = 0;
  for (const doc of locks.docs) {
    if (doc.data()?.adopted !== true) continue;
    await queueAccessLogsOp(doc.id).catch((e) => console.error('[accesslogs-sweep] failed', doc.id, e));
    queued++;
  }
  await cfgRef.set({ lastSweepAt: FieldValue.serverTimestamp() }, { merge: true });
  return { queued };
}

// ── Record → logs/{id} ────────────────────────────────────────────────────────

/** One record as the gateway reports it (see gateway_client.cpp AccessRecord). */
export interface AccessRecordIn {
  at: number; // epoch seconds UTC
  type: number; // TTLock LogOperate record type
  who?: string;
  battery?: number;
  recordId?: number;
}

// TTLock LogOperate.OPERATE_TYPE_* → what the Logs page shows. Anything not
// listed is a system event with the raw type in the action text.
// BLE record types — com.ttlock.bl.sdk.constant.LogOperate (SDK 3.5.6 + newer decompile for 93+).
// Numbering differs from the cloud API's recordType; don't mix the two.
const RECORD_TYPES: Record<number, { action: string; method: string; result: string }> = {
  1: { action: 'Unlocked (phone)', method: 'app', result: 'granted' },
  3: { action: 'Unlocked (server)', method: 'app', result: 'granted' },
  4: { action: 'Unlocked', method: 'code', result: 'granted' },
  5: { action: 'Code changed on keypad', method: 'code', result: 'info' },
  6: { action: 'Code deleted on keypad', method: 'code', result: 'info' },
  7: { action: 'Wrong code', method: 'code', result: 'denied' },
  8: { action: 'All codes deleted on keypad', method: 'code', result: 'info' },
  9: { action: 'Code kicked out', method: 'code', result: 'info' },
  10: { action: 'Unlocked (delete code)', method: 'code', result: 'granted' },
  11: { action: 'Code expired', method: 'code', result: 'denied' },
  12: { action: 'Storage full', method: 'system', result: 'denied' },
  13: { action: 'Code blocked', method: 'code', result: 'denied' },
  14: { action: 'Lock rebooted', method: 'system', result: 'info' },
  15: { action: 'Card added', method: 'card', result: 'info' },
  16: { action: 'Cards cleared', method: 'system', result: 'info' },
  17: { action: 'Unlocked', method: 'card', result: 'granted' },
  18: { action: 'Card deleted', method: 'card', result: 'info' },
  19: { action: 'Unlocked (wristband)', method: 'app', result: 'granted' },
  20: { action: 'Unlocked (fingerprint)', method: 'app', result: 'granted' },
  21: { action: 'Fingerprint added', method: 'system', result: 'info' },
  22: { action: 'Fingerprint rejected', method: 'app', result: 'denied' },
  23: { action: 'Fingerprint deleted', method: 'system', result: 'info' },
  24: { action: 'Fingerprints cleared', method: 'system', result: 'info' },
  25: { action: 'Card rejected', method: 'card', result: 'denied' },
  26: { action: 'Locked (phone)', method: 'app', result: 'info' },
  27: { action: 'Unlocked (mechanical key)', method: 'system', result: 'granted' },
  28: { action: 'Unlocked (gateway)', method: 'app', result: 'granted' },
  29: { action: 'Illegal unlock', method: 'system', result: 'denied' },
  30: { action: 'Door closed (sensor)', method: 'system', result: 'info' },
  31: { action: 'Door opened (sensor)', method: 'system', result: 'info' },
  32: { action: 'Opened from inside', method: 'system', result: 'info' },
  33: { action: 'Locked (fingerprint)', method: 'app', result: 'info' },
  34: { action: 'Locked', method: 'code', result: 'info' },
  35: { action: 'Locked', method: 'card', result: 'info' },
  36: { action: 'Locked (mechanical key)', method: 'system', result: 'info' },
  37: { action: 'Remote control', method: 'app', result: 'info' },
  38: { action: 'Code rejected (reversed)', method: 'code', result: 'denied' },
  39: { action: 'Card rejected (reversed)', method: 'card', result: 'denied' },
  40: { action: 'Fingerprint rejected (reversed)', method: 'app', result: 'denied' },
  41: { action: 'App rejected (reversed)', method: 'app', result: 'denied' },
  51: { action: 'Card blocked', method: 'card', result: 'denied' },
  52: { action: 'Deadlocked (app)', method: 'app', result: 'info' },
  55: { action: 'Wireless key fob', method: 'app', result: 'granted' },
  56: { action: 'Wireless keypad', method: 'code', result: 'granted' },
  57: { action: 'Unlocked (QR code)', method: 'app', result: 'granted' },
  58: { action: 'QR code rejected', method: 'app', result: 'denied' },
  67: { action: 'Unlocked (face)', method: 'app', result: 'granted' },
  68: { action: 'Face rejected (reversed)', method: 'app', result: 'denied' },
  69: { action: 'Locked (face)', method: 'app', result: 'info' },
  70: { action: 'Face added', method: 'system', result: 'info' },
  71: { action: 'Face rejected (outside hours)', method: 'app', result: 'denied' },
  72: { action: 'Face deleted', method: 'system', result: 'info' },
  73: { action: 'Faces cleared', method: 'system', result: 'info' },
  74: { action: 'CPU card rejected', method: 'card', result: 'denied' },
  75: { action: 'Unlocked (app auth key)', method: 'app', result: 'granted' },
  76: { action: 'Unlocked (gateway auth key)', method: 'app', result: 'granted' },
  77: { action: 'App key OK, awaiting 2nd factor', method: 'app', result: 'info' },
  78: { action: 'Code OK, awaiting 2nd factor', method: 'code', result: 'info' },
  79: { action: 'Fingerprint OK, awaiting 2nd factor', method: 'app', result: 'info' },
  80: { action: 'Card OK, awaiting 2nd factor', method: 'card', result: 'info' },
  81: { action: 'Face OK, awaiting 2nd factor', method: 'app', result: 'info' },
  82: { action: 'Key fob OK, awaiting 2nd factor', method: 'app', result: 'info' },
  83: { action: 'Palm vein OK, awaiting 2nd factor', method: 'app', result: 'info' },
  84: { action: 'Unlocked (palm vein)', method: 'app', result: 'granted' },
  85: { action: 'Palm vein rejected (reversed)', method: 'app', result: 'denied' },
  86: { action: 'Locked (palm vein)', method: 'app', result: 'info' },
  87: { action: 'Palm vein added', method: 'system', result: 'info' },
  88: { action: 'Palm vein rejected', method: 'app', result: 'denied' },
  89: { action: 'Palm vein deleted', method: 'system', result: 'info' },
  90: { action: 'Palm veins cleared', method: 'system', result: 'info' },
  91: { action: 'Card rejected', method: 'card', result: 'denied' },
  92: { action: 'Unlocked (admin code)', method: 'code', result: 'granted' },
  93: { action: 'Code added', method: 'code', result: 'info' },
  94: { action: 'Unlocked (3rd-party device)', method: 'app', result: 'granted' },
  95: { action: 'Locked (3rd-party device)', method: 'app', result: 'info' },
  96: { action: '3rd-party device rejected (reversed)', method: 'app', result: 'denied' },
  97: { action: '3rd-party device rejected (outside hours)', method: 'app', result: 'denied' },
  98: { action: '3rd-party device OK, awaiting 2nd factor', method: 'app', result: 'info' },
  99: { action: '3rd-party device added', method: 'system', result: 'info' },
  100: { action: '3rd-party device deleted', method: 'system', result: 'info' },
  101: { action: '3rd-party devices cleared', method: 'system', result: 'info' },
  115: { action: 'High temperature alarm', method: 'system', result: 'denied' },
  116: { action: 'Fire alarm', method: 'system', result: 'denied' },
};

/**
 * Write reported records into logs/{mac_at_type_who}. Doc ids are derived from
 * the record, so a re-delivered report (or a lock that re-hands-out a page)
 * overwrites rather than duplicates. Resolves the credential to a user name via
 * accessCodes.code / accessCards.uid, and the lock's name/zone from locks/{mac}.
 * Reads happen before writes (transaction rule), so callers pass the lock doc.
 */
export async function writeAccessRecords(
  t: Transaction,
  mac: string,
  lock: DocumentData | undefined,
  records: AccessRecordIn[],
): Promise<number> {
  if (!records.length) return 0;
  const whos = [...new Set(records.map((r) => r.who).filter((w): w is string => !!w))];
  const names = new Map<string, string>();
  if (whos.length) {
    // ponytail: one whole-collection read each; index by value if these grow past a few hundred.
    const [codes, cards] = await Promise.all([
      t.get(db.collection('accessCodes')),
      t.get(db.collection('accessCards')),
    ]);
    for (const d of codes.docs) {
      const c = d.data();
      if (typeof c.code === 'string' && typeof c.name === 'string') names.set(c.code, c.name);
    }
    for (const d of cards.docs) {
      const c = d.data();
      if (typeof c.uid === 'number' && typeof c.name === 'string') names.set(String(c.uid), c.name);
    }
  }
  const lockName = typeof lock?.name === 'string' ? lock.name : mac;
  const zone = typeof lock?.zone === 'string' ? lock.zone : '—';
  let n = 0;
  for (const r of records) {
    if (typeof r.at !== 'number' || typeof r.type !== 'number') continue;
    const kind = RECORD_TYPES[r.type] ?? { action: `Unknown event (type ${r.type})`, method: 'system', result: 'info' };
    const who = typeof r.who === 'string' ? r.who : '';
    const id = `${mac}_${r.at}_${r.type}_${who}`.replace(/[^\w.-]/g, '_');
    t.set(db.doc(`logs/${id}`), {
      id,
      at: Timestamp.fromMillis(r.at * 1000),
      lockId: mac,
      lock: lockName,
      zone,
      user: (who && names.get(who)) ?? (who || '—'),
      credential: who,
      recordType: r.type,
      ...kind,
      ...(typeof r.battery === 'number' ? { battery: r.battery } : {}),
      ...(typeof r.recordId === 'number' ? { recordId: r.recordId } : {}),
    });
    n++;
  }
  return n;
}
