// ------------------------------------------------------------------
// Offline cache of lock unlock credentials.
//
// Direct BLE unlock (see lock-control.ts) needs each lock's AES + unlock key,
// which live server-side in the firewalled lockSecrets/{mac}. To let the Nearby
// screen work with no network, the admin app pulls EVERY lock's creds in one
// call on launch (callable `getUnlockCredentials` with no mac) and stores them
// in localStorage. An unlock then reads straight from that cache, falling back
// to a single-lock network fetch only on a cache miss (a lock adopted since the
// last prefetch).
//
// Security note: these are plaintext lock secrets at rest in localStorage. That's
// acceptable for an admin device the operator controls (and on Capacitor the
// store is sandboxed to the app), but it is the reason the callable withholds
// adminPs — a leaked cache can open doors, not re-key locks. Tighten alongside
// the callable's auth gate when real admin auth lands.
// ------------------------------------------------------------------
import { httpsCallable } from 'firebase/functions';
import type { LockData } from '@/ttlock-core';
import { functions, orgId } from './firebase';

/** The credential subset returned by the `getUnlockCredentials` callable. */
export interface UnlockCredentials {
  mac: string;
  aesKeyHex: string;
  unlockKey: number;
  adminPs: number; // admin passcode — for management ops, battery read, time calibrate
  version: {
    protocolType: number;
    subVersion: number;
    scene: number;
    groupId: number;
    orgId: number;
  };
}

/** Map vended credentials onto the TTLock core's LockData (admin role drives any op). */
export function toLockData(creds: UnlockCredentials): LockData {
  return {
    id: creds.mac,
    name: creds.mac,
    mac: creds.mac,
    role: 'admin',
    version: creds.version,
    aesKey: creds.aesKeyHex,
    unlockKey: creds.unlockKey,
    adminPs: creds.adminPs,
    createdAt: Date.now(),
  };
}

interface CacheShape {
  at: number; // epoch ms of the last successful prefetch
  locks: Record<string, UnlockCredentials>; // keyed by canonical (uppercase) MAC
}

// v2 added adminPs to the cached shape; bump so a pre-v2 cache (unlock-only) is
// dropped rather than serving adminPs-less creds to the management/battery path.
const LS_KEY = 'keyper.lockCredentials.v2';
const storageKey = () => import.meta.env.KEYPER_RUST ? `${LS_KEY}.${orgId}` : LS_KEY;

const getCredentials = httpsCallable<{ mac?: string }, { locks: UnlockCredentials[] }>(
  functions,
  'getUnlockCredentials',
);

/** Canonical cache key: uppercased MAC, matching what the callable returns. */
function key(mac: string): string {
  return mac.toUpperCase();
}

function readCache(): CacheShape {
  try {
    const raw = localStorage.getItem(storageKey());
    if (raw) {
      const parsed = JSON.parse(raw) as CacheShape;
      if (parsed && typeof parsed === 'object' && parsed.locks) return parsed;
    }
  } catch {
    /* corrupt/unavailable storage — fall through to an empty cache */
  }
  return { at: 0, locks: {} };
}

function writeCache(cache: CacheShape): void {
  try {
    localStorage.setItem(storageKey(), JSON.stringify(cache));
  } catch {
    /* storage full/disabled — unlocking still works online this session */
  }
}

/** Epoch ms of the last successful prefetch, or 0 if the cache is empty. */
export function credentialsCachedAt(): number {
  return readCache().at;
}

/** Look up one lock's cached credentials (no network). Null on a miss. */
export function getCachedCredentials(mac: string): UnlockCredentials | null {
  return readCache().locks[key(mac)] ?? null;
}

/**
 * Pull EVERY lock's credentials and replace the cache. Call on app launch (and
 * after adopting a lock) so the Nearby screen can unlock offline. Returns the
 * number of locks cached. Best-effort: a network failure leaves the prior cache
 * intact and rethrows so the caller can decide whether to surface it.
 */
export async function prefetchAllCredentials(): Promise<number> {
  const { data } = await getCredentials({});
  const locks: Record<string, UnlockCredentials> = {};
  for (const c of data.locks) locks[key(c.mac)] = c;
  writeCache({ at: Date.now(), locks });
  return data.locks.length;
}

/**
 * Resolve one lock's credentials for an unlock: cache first (works offline), then
 * a single-lock network fetch on a miss (which also updates the cache). Throws if
 * neither path yields credentials.
 */
export async function resolveCredentials(mac: string): Promise<UnlockCredentials> {
  const cached = getCachedCredentials(mac);
  if (cached) return cached;

  const { data } = await getCredentials({ mac });
  const cred = data.locks[0];
  if (!cred) throw new Error(`no credentials available for lock ${mac}`);

  const cache = readCache();
  cache.locks[key(cred.mac)] = cred;
  writeCache(cache);
  return cred;
}
