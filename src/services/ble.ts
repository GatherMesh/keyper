// ------------------------------------------------------------------
// Nearby-lock BLE discovery (Capacitor only).
//
// TTLocks advertise the 16-bit service alias 0x1910 within the standard
// Bluetooth base UUID (see gateway/src/ttlock/constants.h). We scan with that
// service as a filter, so the OS hands us back only locks — no unrelated BLE
// peripherals — and surface them strongest-signal-first for the phone app.
//
// This is a thin client-side discovery aid: it does NOT speak the TTLock
// protocol (the gateway firmware owns adopt/unlock). It just answers "which
// locks can this phone hear right now?". The native scan only exists on a
// Capacitor build — `isBleSupported()` gates the UI so the SPA/web build never
// tries to start a scan.
// ------------------------------------------------------------------
import { ref, computed, readonly } from 'vue';
import { Platform } from 'quasar';
import { BleClient, type ScanResult } from '@capacitor-community/bluetooth-le';

/** The TTLock GATT service. Full 128-bit form of the 0x1910 alias. */
export const LOCK_SERVICE_UUID = '00001910-0000-1000-8000-00805f9b34fb';

/** Drop a lock from the list once we haven't heard an advert for this long. */
const STALE_MS = 10_000;

export interface NearbyLock {
  /** Platform device handle — the BLE MAC on Android, an opaque UUID on iOS. */
  deviceId: string;
  /** Advertised name, if any (TTLocks usually advertise their model/MAC). */
  name: string | null;
  /** Signal strength in dBm (closer to 0 = nearer). */
  rssi: number;
  /** Epoch ms of the most recent advert — drives stale eviction. */
  lastSeen: number;
}

/** BLE scanning only exists on a native Capacitor build. */
export function isBleSupported(): boolean {
  return Platform.is.capacitor === true;
}

/**
 * Bring up the BLE stack once (prompting for Bluetooth/location permission on first
 * run). Shared by the scanner and the direct-unlock transport so both go through a
 * single initialize — calling it again is a cheap no-op.
 */
export async function ensureBleInitialized(): Promise<void> {
  if (initialized) return;
  // androidNeverForLocation: we use BLE to find/operate locks, not to infer
  // location, so opt out of the coarse-location permission coupling where possible.
  await BleClient.initialize({ androidNeverForLocation: true });
  initialized = true;
}

// Module-level singleton state, so the list survives navigation between pages
// and a scan started on one screen is observable from another.
const seen = ref<Map<string, NearbyLock>>(new Map());
const scanning = ref(false);
const error = ref<string | null>(null);
let initialized = false;
let pruneTimer: ReturnType<typeof setInterval> | null = null;

/** Nearby locks, strongest signal first, with stale sightings pruned. */
export const nearbyLocks = computed<NearbyLock[]>(() =>
  [...seen.value.values()].sort((a, b) => b.rssi - a.rssi),
);

function onResult(result: ScanResult): void {
  const next = new Map(seen.value);
  next.set(result.device.deviceId, {
    deviceId: result.device.deviceId,
    name: result.localName ?? result.device.name ?? null,
    rssi: result.rssi ?? -127,
    lastSeen: Date.now(),
  });
  seen.value = next;
}

/** Evict locks we've stopped hearing, so the list reflects what's actually near. */
function prune(): void {
  const cutoff = Date.now() - STALE_MS;
  let changed = false;
  const next = new Map(seen.value);
  for (const [id, lock] of next) {
    if (lock.lastSeen < cutoff) {
      next.delete(id);
      changed = true;
    }
  }
  if (changed) seen.value = next;
}

/**
 * Begin scanning for nearby locks. Initializes the BLE stack (prompting for
 * Bluetooth / location permission on first run) and filters adverts to the
 * TTLock service. Safe to call when already scanning. No-op off Capacitor.
 */
export async function startScan(): Promise<void> {
  if (!isBleSupported() || scanning.value) return;
  error.value = null;
  try {
    await ensureBleInitialized();
    seen.value = new Map();
    await BleClient.requestLEScan({ services: [LOCK_SERVICE_UUID] }, onResult);
    scanning.value = true;
    pruneTimer = setInterval(prune, 2_000);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    scanning.value = false;
  }
}

/** Stop an in-progress scan. Safe to call when not scanning. */
export async function stopScan(): Promise<void> {
  if (pruneTimer) {
    clearInterval(pruneTimer);
    pruneTimer = null;
  }
  if (!isBleSupported() || !scanning.value) return;
  scanning.value = false;
  try {
    await BleClient.stopLEScan();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

/** Reactive scan state for components. */
export function useNearbyLocks() {
  return {
    nearbyLocks,
    scanning: readonly(scanning),
    error: readonly(error),
    startScan,
    stopScan,
  };
}
