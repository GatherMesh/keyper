// @ts-nocheck — vendored from the upstream ttlock-core module. This portable
// TTLock protocol core is type-checked in its source repo; keyper's stricter tsconfig
// (noUncheckedIndexedAccess, exactOptionalPropertyTypes) flags only style issues here.
// Suppressed to keep this a faithful copy that can be re-synced from upstream.

import type { LockVersion } from './protocol/envelope';

export type LockRole = 'admin' | 'ekey';

/**
 * Everything we persist for a lock. This is OUR clean schema (we own both ends) — not the official
 * obfuscated `encodeLockData` base64 blob. An `admin` record carries `adminPs`/`adminPasscode`; an
 * `ekey` record omits them and instead carries a validity window. Both can lock/unlock because they
 * share `aesKey` + `unlockKey`.
 */
export interface LockData {
  id: string;
  name: string;
  mac: string; // "AA:BB:CC:DD:EE:FF"
  role: LockRole;
  version: LockVersion;
  aesKey: string; // 16-byte key, lowercase hex (32 chars)
  unlockKey: number; // u32, summed with the lock challenge to authorise lock/unlock
  adminPs?: number; // u32, admin only
  adminPasscode?: string; // admin keyboard passcode, admin only
  features?: string; // hex feature bitmask from SEARCH_DEVICE_FEATURE
  battery?: number; // 0-100, last seen
  createdAt: number;
  // eKey validity window (ekey role only), epoch ms. Enforced app-side for this demo.
  validFrom?: number;
  validTo?: number;
}

/** A passcode stored on the lock (Phase 2). */
export interface Passcode {
  type: 'permanent' | 'period';
  code: string;
  startDate?: number;
  endDate?: number;
}

/** An IC card stored on the lock (Phase 2). */
export interface ICCard {
  cardNumber: string;
  startDate?: number;
  endDate?: number;
}

/** Result of a lock/unlock operation. */
export interface OperationResult {
  success: boolean;
  battery?: number;
  error?: string;
}
