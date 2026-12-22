// @ts-nocheck — vendored from the upstream ttlock-core module. This portable
// TTLock protocol core is type-checked in its source repo; keyper's stricter tsconfig
// (noUncheckedIndexedAccess, exactOptionalPropertyTypes) flags only style issues here.
// Suppressed to keep this a faithful copy that can be re-synced from upstream.

/**
 * Lock-zone date encoding.
 *
 * The lock stores time as per-byte DECIMAL components: `yy MM dd HH mm [ss]`, e.g. 2026-06-19
 * 14:30:00 → [26, 6, 19, 14, 30, 0]. The SDK derives these via
 * `DigitUtil.convertTimeToByteArray(SimpleDateFormat("yyMMddHHmmss"))` after shifting the instant
 * into the lock's timezone (`convertTimestamp2LockZoneTimestamp`).
 *
 * We reproduce the same wall-clock without a tz library: the displayed components equal the UTC
 * components of `(instant + lockOffset)`. When `lockOffsetMs` is omitted we use the host's own UTC
 * offset, which yields local wall-clock — correct whenever the phone and lock share a timezone
 * (the common case for this demo).
 */

export interface LockTimeParts {
  yy: number;
  MM: number;
  dd: number;
  HH: number;
  mm: number;
  ss: number;
}

export function lockWallParts(date: Date, lockOffsetMs?: number): LockTimeParts {
  const off = lockOffsetMs ?? -date.getTimezoneOffset() * 60000;
  const w = new Date(date.getTime() + off);
  return {
    yy: w.getUTCFullYear() % 100,
    MM: w.getUTCMonth() + 1,
    dd: w.getUTCDate(),
    HH: w.getUTCHours(),
    mm: w.getUTCMinutes(),
    ss: w.getUTCSeconds(),
  };
}

/** 6 bytes: yy MM dd HH mm ss (used by unlock embedded time, time calibrate). */
export function dateToBytes6(date: Date, lockOffsetMs?: number): Uint8Array {
  const p = lockWallParts(date, lockOffsetMs);
  return new Uint8Array([p.yy, p.MM, p.dd, p.HH, p.mm, p.ss]);
}

/** 5 bytes: yy MM dd HH mm (used by validity windows). */
export function dateToBytes5(date: Date, lockOffsetMs?: number): Uint8Array {
  const p = lockWallParts(date, lockOffsetMs);
  return new Uint8Array([p.yy, p.MM, p.dd, p.HH, p.mm]);
}
