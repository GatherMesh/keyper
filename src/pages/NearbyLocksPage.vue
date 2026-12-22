<template>
  <div class="column" style="gap: 18px">
    <div>
      <div class="row items-center justify-between" style="margin: 0 2px 8px">
        <div class="kp-sec-head" style="margin: 0">Nearby Locks</div>
        <q-btn
          dense
          unelevated
          :color="scanning ? 'negative' : 'primary'"
          size="sm"
          :icon="scanning ? 'stop' : 'bluetooth_searching'"
          :label="scanning ? 'Stop' : 'Scan'"
          @click="toggle"
        />
      </div>

      <!-- Status strip -->
      <div class="kp-card overflow-hidden" style="margin-bottom: 14px">
        <div class="kp-scanstrip row items-center no-wrap">
          <q-spinner v-if="scanning" color="primary" size="15px" />
          <q-icon v-else name="bluetooth" size="16px" style="color: var(--kp-faint)" />
          <span class="col" :style="{ color: error ? 'var(--kp-red)' : undefined }">
            {{ statusText }}
          </span>
          <span v-if="nearbyLocks.length" class="kp-mono kp-count">{{ nearbyLocks.length }}</span>
        </div>
      </div>

      <!-- Lock cards -->
      <div class="column" style="gap: 12px">
        <div v-for="l in rows" :key="l.deviceId" class="kp-card kp-lockcard">
          <div class="row items-center no-wrap" style="gap: 12px">
            <q-icon
              name="lock"
              size="22px"
              :style="{ color: l.known ? 'var(--kp-accent)' : 'var(--kp-faint)' }"
            />
            <div
              class="col"
              style="min-width: 0; cursor: pointer"
              @click="l.known && open(l.known.id)"
            >
              <div class="text-weight-medium ellipsis">
                {{ l.known?.name ?? l.name ?? 'Unknown lock' }}
              </div>
              <div class="kp-mono kp-sub ellipsis">{{ l.name ?? l.deviceId }}</div>
            </div>
            <span class="kp-pill" :class="l.known ? 'kp-pill--known' : 'kp-pill--new'">
              {{ l.known ? 'Adopted' : 'Unknown' }}
            </span>
          </div>

          <div class="kp-lockcard__foot column" style="gap: 10px">
            <div
              class="kp-mono row items-center no-wrap"
              style="gap: 6px"
              :style="{ color: rssiColor(l.rssi) }"
            >
              <KpSignalBars :rssi="l.rssi" />
              {{ l.rssi }} dBm
            </div>

            <!-- Operate — only for adopted locks we hold credentials for, on a BLE build. -->
            <template v-if="canOperate(l)">
              <!-- Big primary action: open the door directly over BLE. -->
              <q-btn
                unelevated
                color="primary"
                class="full-width"
                size="lg"
                icon="lock_open"
                label="Unlock"
                :loading="uState(l).status === 'busy'"
                @click.stop="unlock(l)"
              />
              <div
                v-if="uState(l).msg"
                class="kp-actionmsg text-center"
                :style="{ color: uState(l).status === 'ok' ? 'var(--kp-green)' : 'var(--kp-red)' }"
              >
                {{ uState(l).msg }}
              </div>

              <!-- Act as a temporary gateway: claim + run this lock's pending ops, set
                   its clock and refresh its battery. -->
              <q-btn
                outline
                color="primary"
                class="full-width"
                size="md"
                icon="sync"
                label="Sync ops"
                :loading="sState(l).status === 'busy'"
                @click.stop="sync(l)"
              />

              <!-- Enrol credentials on the reader itself (card tap / finger press). -->
              <div class="row no-wrap" style="gap: 10px">
                <q-btn
                  outline
                  color="primary"
                  class="col"
                  size="md"
                  icon="badge"
                  label="Add card"
                  @click.stop="startEnrol(l, 'card')"
                />
                <q-btn
                  outline
                  color="primary"
                  class="col"
                  size="md"
                  icon="fingerprint"
                  label="Add fingerprint"
                  @click.stop="startEnrol(l, 'fingerprint')"
                />
              </div>
              <div
                v-if="sState(l).msg"
                class="kp-actionmsg text-center"
                :style="{
                  color:
                    sState(l).status === 'ok'
                      ? 'var(--kp-green)'
                      : sState(l).status === 'err'
                        ? 'var(--kp-red)'
                        : 'var(--kp-muted)',
                }"
              >
                {{ sState(l).msg }}
              </div>
            </template>
          </div>
        </div>

        <EnrollAtLockDialog
          v-if="enrolTarget"
          v-model="enrolOpen"
          :type="enrolType"
          :device-id="enrolTarget.deviceId"
          :lock="enrolTarget.lock"
          :rssi="enrolTarget.rssi"
        />

        <div v-if="!nearbyLocks.length && scanning" class="kp-empty kp-card">
          No locks heard yet…
        </div>
        <div v-else-if="!nearbyLocks.length" class="kp-empty kp-card">
          No nearby locks. Start a scan to look for locks around you.
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { useRouter, onBeforeRouteLeave } from 'vue-router';
import { useDataStore } from '@/stores/data';
import { useNearbyLocks, isBleSupported, type NearbyLock } from '@/services/ble';
import { unlockNearbyLock } from '@/services/lock-control';
import { syncNearbyLock, type SyncReport } from '@/services/mobile-gateway';
import type { Lock } from '@/data/access-control';
import KpSignalBars from '@/components/KpSignalBars.vue';
import EnrollAtLockDialog from '@/components/EnrollAtLockDialog.vue';

const router = useRouter();
const data = useDataStore();
const { nearbyLocks, scanning, error, startScan, stopScan } = useNearbyLocks();

const open = (id: string) => router.push({ name: 'lock', params: { id } });

const statusText = computed(() => {
  if (error.value) return error.value;
  if (scanning.value) return 'Scanning for locks advertising the TTLock service…';
  if (!isBleSupported()) return 'Bluetooth scanning is only available in the mobile app.';
  return 'Tap Scan to discover locks within Bluetooth range.';
});

function toggle(): void {
  if (scanning.value) void stopScan();
  else void startScan();
}

// Two ways to tie a sighting back to a managed lock:
//  • Android — the BLE deviceId IS the MAC, so match it against lock.mac.
//  • iOS — the deviceId is an opaque per-device UUID (not the MAC, and not stable
//    across phones), but the advertised name is visible and unique. The gateway
//    records that name on lock.bleName, so we match the sighting's name against it.
const byMac = computed(() => {
  const m = new Map<string, Lock>();
  for (const l of data.locks) m.set(l.mac.toUpperCase(), l);
  return m;
});

const byBleName = computed(() => {
  const m = new Map<string, Lock>();
  for (const l of data.locks) if (l.bleName) m.set(l.bleName.toUpperCase(), l);
  return m;
});

function resolve(l: NearbyLock): Lock | null {
  return (
    byMac.value.get(l.deviceId.toUpperCase()) ??
    (l.name ? byBleName.value.get(l.name.toUpperCase()) : null) ??
    null
  );
}

const rows = computed(() =>
  nearbyLocks.value.map((l: NearbyLock) => ({
    ...l,
    known: resolve(l),
  })),
);

type Row = (typeof rows.value)[number];

// ── BLE actions (unlock + sync) ───────────────────────────────────────────────
// Per-device, per-action state keyed by the BLE handle so each card tracks its own
// spinner/result independently.
type ActionStatus = 'idle' | 'busy' | 'ok' | 'err';
interface ActionState {
  status: ActionStatus;
  msg?: string;
}
const unlockState = reactive<Record<string, ActionState>>({});
const syncState = reactive<Record<string, ActionState>>({});
const uState = (l: Row): ActionState => unlockState[l.deviceId] ?? { status: 'idle' };
const sState = (l: Row): ActionState => syncState[l.deviceId] ?? { status: 'idle' };

// We only hold credentials for adopted locks, and direct BLE only works on-device.
function canOperate(l: Row): boolean {
  return isBleSupported() && !!l.known && l.known.adopted !== false;
}

// Gateway auth for the "sync ops" path reuses any admin-minted API key.
const apiKey = computed(() => data.apiKeys[0]?.key ?? '');

/**
 * Run a BLE action with the scan paused (iOS CoreBluetooth is unreliable
 * connecting while scanning), resuming the scan and clearing the result chip
 * afterwards. `fn` returns the card's resulting state; thrown errors become 'err'.
 */
async function runBleAction(
  store: Record<string, ActionState>,
  key: string,
  fn: () => Promise<ActionState>,
): Promise<void> {
  store[key] = { status: 'busy' };
  const wasScanning = scanning.value;
  if (wasScanning) await stopScan();
  try {
    store[key] = await fn();
  } catch (e) {
    store[key] = { status: 'err', msg: e instanceof Error ? e.message : String(e) };
  } finally {
    // Only resume scanning if we're STILL on this page — navigating away mid-action
    // must not silently restart the radio after we've left.
    if (wasScanning && isBleSupported() && active.value) void startScan();
    const settled = store[key]?.status;
    setTimeout(() => {
      if (store[key]?.status === settled) store[key] = { status: 'idle' };
    }, 5000);
  }
}

async function unlock(l: Row): Promise<void> {
  if (!l.known) return;
  const mac = l.known.mac;
  await runBleAction(unlockState, l.deviceId, async () => {
    const res = await unlockNearbyLock(l.deviceId, mac);
    return res.success
      ? { status: 'ok', msg: res.battery != null ? `Unlocked · ${res.battery}%` : 'Unlocked' }
      : { status: 'err', msg: res.error ?? 'Unlock failed' };
  });
}

// ── Enrol at lock (card tap / finger press) ───────────────────────────────────
// The dialog runs its own BLE session, so pause the scan while it's open (iOS
// CoreBluetooth is unreliable connecting mid-scan) and resume when it closes.
const enrolOpen = ref(false);
const enrolType = ref<'card' | 'fingerprint'>('card');
const enrolTarget = ref<{ deviceId: string; lock: Lock; rssi: number } | null>(null);
let enrolPausedScan = false;

function startEnrol(l: Row, type: 'card' | 'fingerprint'): void {
  if (!l.known) return;
  enrolType.value = type;
  enrolTarget.value = { deviceId: l.deviceId, lock: l.known, rssi: l.rssi };
  enrolPausedScan = scanning.value;
  if (enrolPausedScan) void stopScan();
  enrolOpen.value = true;
}

watch(enrolOpen, (v) => {
  if (!v && enrolPausedScan && isBleSupported() && active.value) void startScan();
});

async function sync(l: Row): Promise<void> {
  if (!l.known) return;
  const mac = l.known.mac;
  const rssi = l.rssi;
  await runBleAction(syncState, l.deviceId, async () => {
    const r = await syncNearbyLock(l.deviceId, mac, rssi, apiKey.value);
    return { status: r.opsFailed ? 'err' : 'ok', msg: syncMsg(r) };
  });
}

/** One-line summary of a temporary-gateway sync for the card. */
function syncMsg(r: SyncReport): string {
  const parts: string[] = [];
  if (r.opsClaimed) parts.push(`${r.opsDone}/${r.opsClaimed} ops`);
  if (r.opsFailed) parts.push(`${r.opsFailed} failed`);
  if (r.opsSkipped) parts.push(`${r.opsSkipped} skipped`);
  if (r.timeSynced) parts.push('time set');
  if (r.battery != null) parts.push(`${r.battery}%`);
  return parts.length ? `Synced · ${parts.join(' · ')}` : 'Nothing to sync';
}

/** Signal-strength colour: strong (near 0) green, weak red. */
function rssiColor(rssi: number): string {
  if (rssi >= -65) return 'var(--kp-green)';
  if (rssi >= -85) return 'var(--kp-amber)';
  return 'var(--kp-red)';
}

// True only while this page is mounted/current, so an in-flight BLE action's
// finally block doesn't restart the scan after we've navigated away.
const active = ref(true);

function leave(): void {
  active.value = false;
  void stopScan();
}

// Auto-start scanning when the page opens (no-op off a Capacitor build), and make
// sure the radio is off whenever we leave — both on route change (fires before the
// component tears down) and on unmount as a backstop.
onMounted(() => void startScan());
onBeforeRouteLeave(leave);
onBeforeUnmount(leave);
</script>

<style scoped lang="scss">
.kp-sec-head {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.5px;
  text-transform: uppercase;
  color: var(--kp-muted);
}
.kp-scanstrip {
  gap: 10px;
  padding: 11px 18px;
  font-size: 12px;
  color: var(--kp-ink-2);
  background: var(--kp-surface-2);
}
.kp-count {
  font-size: 11px;
  color: var(--kp-faint);
}
.kp-lockcard {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.kp-lockcard__foot {
  padding-top: 11px;
  border-top: 1px solid var(--kp-line-3);
  font-size: 12px;
}
.kp-sub {
  font-size: 10.5px;
  color: var(--kp-faint);
}
.kp-actionmsg {
  font-size: 11px;
  font-weight: 600;
}
.kp-pill {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.3px;
  text-transform: uppercase;
}
.kp-pill--known {
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
}
.kp-pill--new {
  background: var(--kp-tan-soft);
  color: var(--kp-tan);
}
.kp-empty {
  padding: 18px;
  font-size: 12px;
  color: var(--kp-faint);
}
</style>
