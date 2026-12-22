// ------------------------------------------------------------------
// Mobile device as a TEMPORARY GATEWAY.
//
// A phone running the Capacitor build can stand in for a hardware gateway: it
// claims a nearby lock's pending ops from the control plane, runs them directly
// over BLE, and reports the results back — reusing the exact same `/jobs` +
// `/jobs/report` HTTP contract the ESP32 firmware speaks (claim → lease → execute
// → report, with all the backoff/parking/actual-state bookkeeping living
// server-side). It authenticates as a gateway with an admin-minted API key and a
// stable per-device `x-gateway-id` (so a real gateway and the phone never
// double-execute — the lease arbitrates).
//
// On every sync we also calibrate the lock's clock and sample its battery (the
// user-visible "set time + update battery"), writing the battery straight onto
// locks/{mac} (the control plane is client-writable for admins) — no op required.
//
// Op coverage is whatever the portable core can do: unlock, passcodes, IC cards
// by number, fingerprints (remove by number; ensure = verify-enrolled, since a
// template only exists where a finger touched the reader), and battery. Ops it
// can't do yet (lock settings, adopt) are simply left unreported, so they stay
// pending for a real gateway.
// ------------------------------------------------------------------
import { doc, getDoc, setDoc, serverTimestamp, Timestamp } from 'firebase/firestore';
import { TTLock, type LockData } from '@/ttlock-core';
import { orgRef, API_BASE } from './firebase';
import { CapacitorBleTransport } from './ttlock-transport';
import { resolveCredentials, toLockData } from './credentials-cache';
import type { BatteryReading } from '@/data/access-control';

const BATTERY_HISTORY_CAP = 60;

// ── Wire shapes (subset of the gateway contract we consume) ───────────────────
interface WireOp {
  opId: string;
  action: string;
  payload?: { value?: string | number; validFrom?: unknown; validTo?: unknown } | null;
}
interface WireJob {
  lockId: string;
  mac: string;
  ops?: WireOp[];
}
interface OpResultOut {
  opId: string;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

export interface SyncReport {
  opsClaimed: number;
  opsDone: number;
  opsFailed: number;
  opsSkipped: number; // claimed but unsupported on mobile — left for a real gateway
  battery: number | null;
  timeSynced: boolean;
}

/** Stable id for THIS device acting as a gateway (persisted so the fleet sees one identity). */
function mobileGatewayId(): string {
  const KEY = 'keyper.mobileGatewayId';
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = 'mobile-' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem(KEY, id);
  }
  return id;
}

function gatewayHeaders(apiKey: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-gateway-id': mobileGatewayId(),
    'x-gateway-key': apiKey,
  };
}

function sameMac(a: string, b: string): boolean {
  return a.toUpperCase() === b.toUpperCase();
}

/** Parse a wire timestamp ({_seconds}/{seconds}/epoch-seconds/null) to a Date, or undefined. */
function toDate(v: unknown): Date | undefined {
  if (v == null) return undefined;
  if (typeof v === 'number') return new Date(v * 1000);
  if (typeof v === 'object') {
    const o = v as { _seconds?: number; seconds?: number };
    const s = o._seconds ?? o.seconds;
    if (typeof s === 'number') return new Date(s * 1000);
  }
  return undefined;
}

// ── HTTP: claim + report (the gateway contract) ───────────────────────────────
async function claimJobs(
  apiKey: string,
  mac: string,
  rssi: number,
): Promise<{ jobs: WireJob[]; lockOffsetMs: number }> {
  const res = await fetch(`${API_BASE}/jobs`, {
    method: 'POST',
    headers: gatewayHeaders(apiKey),
    // Reporting the sighting makes us a candidate for this lock; the same round
    // trip then leases its pending ops back to us.
    body: JSON.stringify({ sightings: [{ mac, rssi }], gateway: { fw: 'mobile-gw' } }),
  });
  if (!res.ok) throw new Error(`claim failed (${res.status}): ${await res.text()}`);
  const data = (await res.json()) as { jobs?: WireJob[]; utcOffsetMinutes?: number };
  const offset = data.utcOffsetMinutes;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || Math.abs(offset) > 840) {
    throw new Error('Gateway API did not return a valid site timezone offset');
  }
  return { jobs: data.jobs ?? [], lockOffsetMs: offset * 60_000 };
}

async function reportResults(
  apiKey: string,
  lockId: string,
  results: OpResultOut[],
): Promise<void> {
  const res = await fetch(`${API_BASE}/jobs/report`, {
    method: 'POST',
    headers: gatewayHeaders(apiKey),
    body: JSON.stringify({ lockId, results }),
  });
  if (!res.ok) throw new Error(`report failed (${res.status}): ${await res.text()}`);
}

// ── Op execution: map a claimed op onto the portable core ─────────────────────
// Returns the result to report, or null for an op we don't handle (left pending).
async function runOp(lock: TTLock, ld: LockData, op: WireOp): Promise<OpResultOut | null> {
  const value = op.payload?.value;
  const ok = (result?: Record<string, unknown>): OpResultOut => ({
    opId: op.opId,
    ok: true,
    ...(result ? { result } : {}),
  });
  const fail = (error?: string): OpResultOut => ({
    opId: op.opId,
    ok: false,
    ...(error ? { error } : {}),
  });

  switch (op.action) {
    case 'unlock': {
      const r = await lock.unlock(ld);
      return r.success ? ok() : fail(r.error);
    }
    case 'ensure_passcode': {
      const code = String(value ?? '');
      const start = toDate(op.payload?.validFrom);
      const end = toDate(op.payload?.validTo);
      // A validTo makes it a period code; otherwise permanent. Only pass `start`
      // when present (exactOptionalPropertyTypes forbids an explicit undefined).
      const r = end
        ? await lock.addPasscode(ld, { code, type: 'period', end, ...(start ? { start } : {}) })
        : await lock.addPasscode(ld, { code, type: 'permanent' });
      // Creates must echo ttlockId (the lock's MAC) so the backend records `actual`.
      return r.success ? ok({ ttlockId: ld.mac }) : fail(r.error);
    }
    case 'remove_passcode': {
      const r = await lock.deletePasscode(ld, String(value ?? ''), 'permanent');
      return r.success ? ok() : fail(r.error);
    }
    case 'ensure_card': {
      const r = await lock.addICCardByNumber(ld, String(value ?? ''));
      return r.success ? ok({ ttlockId: ld.mac }) : fail(r.error);
    }
    case 'remove_card': {
      const r = await lock.deleteICCard(ld, String(value ?? ''));
      return r.success ? ok() : fail(r.error);
    }
    case 'ensure_fingerprint': {
      // A fingerprint template can't be written by number — it only exists where a
      // finger touched the reader (see EnrollAtLockDialog). "Ensuring" one is
      // therefore a VERIFICATION: confirm the number is enrolled on this lock.
      const r = await lock.searchFingerprints(ld);
      if (!r.success) return fail(r.error);
      return r.numbers?.includes(String(value ?? ''))
        ? ok({ ttlockId: ld.mac })
        : fail('fingerprint not enrolled on this lock — enrol it at the lock');
    }
    case 'remove_fingerprint': {
      const r = await lock.deleteFingerprint(ld, String(value ?? ''));
      return r.success ? ok() : fail(r.error);
    }
    case 'read_battery': {
      const clock = await lock.syncTime(ld);
      if (!clock.success) return fail(clock.error ?? 'clock sync failed');
      const r = await lock.readBattery(ld);
      return r.success ? ok({ battery: r.battery }) : fail(r.error);
    }
    case 'read_features': {
      const r = await lock.readFeatures(ld);
      return r.success ? ok({ features: r.features }) : fail(r.error);
    }
    default:
      // lock-settings / adopt — not supported on mobile yet.
      return null;
  }
}

/** Append a battery sample to locks/{mac}, capping the history (mirrors the backend). */
async function persistBattery(mac: string, level: number): Promise<void> {
  const ref = doc(orgRef(), 'locks', mac);
  const snap = await getDoc(ref);
  const prev = (snap.data()?.batteryHistory as BatteryReading[] | undefined) ?? [];
  const history = [...prev, { at: Timestamp.now(), level }].slice(-BATTERY_HISTORY_CAP);
  await setDoc(
    ref,
    { battery: level, batteryAt: serverTimestamp(), batteryHistory: history },
    { merge: true },
  );
}

/**
 * Act as a temporary gateway for one nearby lock: claim its pending ops, run them
 * over BLE, calibrate the clock, sample the battery, then report results upstream
 * and write the battery onto the lock doc.
 *
 * @param deviceId BLE scan handle (MAC on Android, opaque UUID on iOS).
 * @param mac      Canonical lock MAC (the credential + lockState key).
 * @param rssi     Latest sighting strength (drives candidacy in the claim).
 * @param apiKey   An admin-minted API key (gateway auth). Throw early if absent.
 */
export async function syncNearbyLock(
  deviceId: string,
  mac: string,
  rssi: number,
  apiKey: string,
): Promise<SyncReport> {
  if (!apiKey) throw new Error('no API key configured — create one under API Keys first');

  // 1. Claim this lock's pending ops (network). Empty if nothing is pending — we
  //    still connect below to calibrate time + read battery.
  const { jobs, lockOffsetMs } = await claimJobs(apiKey, mac, rssi);
  const job = jobs.find((j) => sameMac(j.mac, mac));
  const ops = job?.ops ?? [];

  const ld = toLockData(await resolveCredentials(mac));
  const lock = new TTLock(new CapacitorBleTransport(deviceId), { lockOffsetMs });

  const results: OpResultOut[] = [];
  let skipped = 0;
  let battery: number | null = null;
  let timeSynced = false;

  try {
    await lock.connect();

    // 2. Execute claimed ops in order (deletes-before-adds is already baked in).
    for (const op of ops) {
      const r = await runOp(lock, ld, op);
      if (r) results.push(r);
      else skipped++;
    }

    // 3. Always calibrate the clock and sample the battery on a sync.
    try {
      const t = await lock.syncTime(ld);
      timeSynced = t.success;
    } catch {
      /* clock calibration is best-effort */
    }
    try {
      const b = await lock.readBattery(ld);
      if (b.success && typeof b.battery === 'number') battery = b.battery;
    } catch {
      /* battery read is best-effort */
    }
  } finally {
    await lock.disconnect();
  }

  // 4. Report op results upstream (records actual credential state / battery op /
  //    backoff). Only when we actually executed something against a claimed job.
  if (job && results.length) await reportResults(apiKey, job.lockId, results);

  // 5. Persist the sampled battery onto the lock doc for the fleet UI.
  if (battery != null) await persistBattery(mac, battery);

  const done = results.filter((r) => r.ok).length;
  return {
    opsClaimed: ops.length,
    opsDone: done,
    opsFailed: results.length - done,
    opsSkipped: skipped,
    battery,
    timeSynced,
  };
}
