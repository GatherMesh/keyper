// ------------------------------------------------------------------
// Direct (phone-side) lock control over BLE.
//
// The gateway is the usual driver of a lock, but a phone running the Capacitor
// build can be standing right next to a lock with no gateway in range. This
// module lets it open the door itself: resolve the lock's unlock credentials
// (from the offline cache, or the backend on a miss — see credentials-cache.ts),
// then run the portable TTLock core over a Capacitor BLE transport — the same
// protocol the gateway firmware speaks, different radio.
//
// Scope is unlock only. We never receive adminPs (the backend withholds it), so
// management ops stay gateway-side; CHECK_USER_TIME → UNLOCK needs just the AES
// key + unlock key.
// ------------------------------------------------------------------
import { TTLock, type OperationResult } from '@/ttlock-core';
import { CapacitorBleTransport } from './ttlock-transport';
import { resolveCredentials, toLockData } from './credentials-cache';

/**
 * Unlock a nearby lock directly from the phone.
 *
 * @param deviceId BLE scan handle for this lock (MAC on Android, opaque UUID on iOS).
 * @param mac      The lock's canonical MAC — the key for its backend credentials.
 *
 * Resolves with the lock's own success/error result; rejects only if we couldn't
 * get credentials or establish the BLE session at all. Credentials come from the
 * offline cache when present, so this works with no network for any cached lock.
 */
export async function unlockNearbyLock(deviceId: string, mac: string): Promise<OperationResult> {
  const creds = await resolveCredentials(mac);
  const lockData = toLockData(creds);

  const lock = new TTLock(new CapacitorBleTransport(deviceId));
  try {
    await lock.connect();
    return await lock.unlock(lockData);
  } finally {
    // Always release the radio so the next scan/connect isn't blocked by a stale link.
    await lock.disconnect();
  }
}
