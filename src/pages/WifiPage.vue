<template>
  <div style="max-width: 760px">
    <!-- ── WiFi networks ─────────────────────────────────────────────── -->
    <div class="kp-card overflow-hidden q-mb-md">
      <div class="kp-section-head">
        <div>WiFi networks</div>
        <q-btn
          unelevated
          no-caps
          dense
          class="kp-btn-soft"
          label="+ Add network"
          @click="startNet"
        />
      </div>

      <!-- Inline create row -->
      <div v-if="addingNet" class="kp-wifi-create row items-center no-wrap">
        <input
          ref="ssidInput"
          v-model="ssid"
          class="kp-wifi-input col"
          placeholder="SSID (network name)"
          :disabled="netBusy"
          @keyup.enter="addNet"
          @keyup.esc="cancelNet"
        />
        <input
          v-model="pass"
          class="kp-wifi-input col"
          placeholder="Password"
          :disabled="netBusy"
          @keyup.enter="addNet"
          @keyup.esc="cancelNet"
        />
        <q-btn
          flat
          no-caps
          dense
          class="kp-btn-ghost"
          label="Cancel"
          :disable="netBusy"
          @click="cancelNet"
        />
        <q-btn
          unelevated
          no-caps
          dense
          color="primary"
          label="Add"
          :loading="netBusy"
          @click="addNet"
        />
      </div>

      <div v-if="!data.wifiNetworks.length" class="kp-wifi-empty">
        No networks yet. Add one so gateways know which APs they may join.
      </div>

      <!-- One block per network: credentials + its own BSSID filter -->
      <div v-for="n in data.wifiNetworks" :key="n.id" class="kp-net">
        <div class="kp-net-head row items-center">
          <div class="col" style="min-width: 0">
            <div class="kp-mono text-weight-medium">{{ n.ssid }}</div>
            <div
              class="kp-mono row items-center no-wrap"
              style="gap: 4px; color: var(--kp-muted); font-size: 12px"
            >
              <span style="overflow: hidden; text-overflow: ellipsis">
                {{ shown.has(n.id) ? n.password : '•'.repeat(10) }}
              </span>
              <q-btn
                flat
                dense
                round
                size="sm"
                :icon="shown.has(n.id) ? 'visibility_off' : 'visibility'"
                @click="toggle(n.id)"
              />
            </div>
          </div>

          <q-btn-toggle
            :model-value="n.bssidMode ?? 'all'"
            unelevated
            no-caps
            dense
            spread
            size="sm"
            toggle-color="primary"
            color="white"
            text-color="dark"
            class="kp-mode-toggle"
            :options="modeOptions"
            @update:model-value="(m: WifiBssidMode) => changeMode(n, m)"
          />

          <q-btn
            flat
            dense
            round
            icon="delete_outline"
            size="sm"
            color="negative"
            @click="confirmDeleteNet(n)"
          />
        </div>

        <!-- BSSID list — only relevant when the network filters by AP. -->
        <div v-if="(n.bssidMode ?? 'all') !== 'all'" class="kp-net-bssids">
          <div class="kp-net-bssids-hint">{{ modeHint(n.bssidMode ?? 'all') }}</div>

          <div v-if="addingBssidFor === n.id" class="kp-wifi-create row items-center no-wrap">
            <input
              ref="bssidInput"
              v-model="bMac"
              class="kp-wifi-input col"
              placeholder="AP MAC (e.g. 02:00:00:00:00:24)"
              :disabled="bBusy"
              @keyup.enter="addBssid(n)"
              @keyup.esc="cancelBssid"
            />
            <input
              v-model="bLabel"
              class="kp-wifi-input col"
              placeholder="Label (optional)"
              :disabled="bBusy"
              @keyup.enter="addBssid(n)"
              @keyup.esc="cancelBssid"
            />
            <q-btn
              flat
              no-caps
              dense
              class="kp-btn-ghost"
              label="Cancel"
              :disable="bBusy"
              @click="cancelBssid"
            />
            <q-btn
              unelevated
              no-caps
              dense
              color="primary"
              label="Add"
              :loading="bBusy"
              @click="addBssid(n)"
            />
          </div>

          <div v-if="!n.bssids?.length" class="kp-net-bssids-empty">
            No access points listed yet.
          </div>

          <div v-for="b in n.bssids ?? []" :key="b.mac" class="kp-bssid-row row items-center">
            <div class="kp-mono text-weight-medium col-auto" style="width: 170px">{{ b.mac }}</div>
            <div class="col" style="color: var(--kp-muted)">{{ b.label || '—' }}</div>
            <q-btn
              flat
              dense
              round
              icon="delete_outline"
              size="sm"
              color="negative"
              @click="confirmRemoveBssid(n, b)"
            />
          </div>

          <div class="kp-net-bssids-foot">
            <q-btn
              v-if="addingBssidFor !== n.id"
              flat
              no-caps
              dense
              class="kp-btn-ghost"
              icon="add"
              label="Add access point"
              @click="startBssid(n)"
            />
          </div>
        </div>
      </div>
    </div>

    <div class="kp-card q-pa-lg">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 6px">How gateways use this</div>
      <div style="font-size: 12px; color: var(--kp-muted); line-height: 1.6">
        Gateways fetch this configuration from the
        <code class="kp-mono">GET /wifi</code> endpoint and roam between the networks listed above.
        Each network filters access points by BSSID independently — an
        <strong>Allow-list</strong> joins only the listed APs (useful when several APs share an SSID
        but only some accept this password), a <strong>Block-list</strong> joins any AP except those
        listed, and <strong>Any AP</strong> joins anything advertising the SSID.
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import {
  createWifiNetwork,
  deleteWifiNetwork,
  setWifiNetworkMode,
  addWifiBssid,
  removeWifiBssid,
} from '@/services/wifi';
import type { WifiNetwork, WifiBssid, WifiBssidMode } from '@/data/access-control';

const $q = useQuasar();
const data = useDataStore();

const modeOptions = [
  { label: 'Any AP', value: 'all' },
  { label: 'Allow-list', value: 'allow' },
  { label: 'Block-list', value: 'block' },
];
function modeHint(mode: WifiBssidMode): string {
  if (mode === 'allow') return 'Gateways join only the access points listed below.';
  return 'Gateways join any access point advertising this SSID except those listed below.';
}

// Which passwords are currently revealed (masked by default).
const shown = ref(new Set<string>());
function toggle(id: string) {
  const next = new Set(shown.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  shown.value = next;
}

// ── WiFi networks ──────────────────────────────────────────────────────
const addingNet = ref(false);
const netBusy = ref(false);
const ssid = ref('');
const pass = ref('');
const ssidInput = ref<HTMLInputElement | null>(null);

function startNet() {
  addingNet.value = true;
  ssid.value = '';
  pass.value = '';
  void nextTick(() => ssidInput.value?.focus());
}
function cancelNet() {
  addingNet.value = false;
  ssid.value = '';
  pass.value = '';
}
async function addNet() {
  if (netBusy.value) return;
  if (!ssid.value.trim()) {
    $q.notify({ type: 'negative', message: 'Enter an SSID' });
    return;
  }
  netBusy.value = true;
  try {
    await createWifiNetwork(ssid.value, pass.value);
    cancelNet();
    $q.notify({ type: 'positive', message: 'Network added' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not add network',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    netBusy.value = false;
  }
}
function confirmDeleteNet(n: WifiNetwork) {
  $q.dialog({
    title: 'Remove network',
    message: `Remove “${n.ssid}”? Gateways will stop joining it on their next refresh.`,
    cancel: true,
    ok: { label: 'Remove', color: 'negative', unelevated: true, noCaps: true },
  }).onOk(() => {
    void removeNet(n);
  });
}
async function removeNet(n: WifiNetwork) {
  try {
    await deleteWifiNetwork(n.id);
    $q.notify({ type: 'positive', message: 'Network removed' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not remove network',
      caption: e instanceof Error ? e.message : String(e),
    });
  }
}

async function changeMode(n: WifiNetwork, mode: WifiBssidMode) {
  if ((n.bssidMode ?? 'all') === mode) return;
  try {
    await setWifiNetworkMode(n.id, mode);
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not change filter mode',
      caption: e instanceof Error ? e.message : String(e),
    });
  }
}

// ── Per-network access points (allow/block list) ───────────────────────
const addingBssidFor = ref<string | null>(null);
const bBusy = ref(false);
const bMac = ref('');
const bLabel = ref('');
const bssidInput = ref<HTMLInputElement | null>(null);

function startBssid(n: WifiNetwork) {
  addingBssidFor.value = n.id;
  bMac.value = '';
  bLabel.value = '';
  void nextTick(() => bssidInput.value?.focus());
}
function cancelBssid() {
  addingBssidFor.value = null;
  bMac.value = '';
  bLabel.value = '';
}
async function addBssid(n: WifiNetwork) {
  if (bBusy.value) return;
  bBusy.value = true;
  try {
    await addWifiBssid(n, bMac.value, bLabel.value);
    cancelBssid();
    $q.notify({ type: 'positive', message: 'Access point added' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not add access point',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    bBusy.value = false;
  }
}
function confirmRemoveBssid(n: WifiNetwork, b: WifiBssid) {
  $q.dialog({
    title: 'Remove access point',
    message: `Remove ${b.mac} from “${n.ssid}”?`,
    cancel: true,
    ok: { label: 'Remove', color: 'negative', unelevated: true, noCaps: true },
  }).onOk(() => {
    void removeBssid(n, b);
  });
}
async function removeBssid(n: WifiNetwork, b: WifiBssid) {
  try {
    await removeWifiBssid(n, b.mac);
    $q.notify({ type: 'positive', message: 'Access point removed' });
  } catch (err) {
    $q.notify({
      type: 'negative',
      message: 'Could not remove access point',
      caption: err instanceof Error ? err.message : String(err),
    });
  }
}
</script>

<style scoped lang="scss">
.kp-net {
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-net-head {
  gap: 12px;
  padding: 12px 18px;
}
.kp-mode-toggle {
  border: 1px solid var(--kp-line);
  border-radius: 8px;
  overflow: hidden;
  font-size: 11px;
  flex: 0 0 auto;
}
.kp-net-bssids {
  background: var(--kp-surface-2);
  border-top: 1px solid var(--kp-line-3);
  padding: 6px 0 4px;
}
.kp-net-bssids-hint {
  padding: 8px 18px 4px;
  font-size: 11.5px;
  color: var(--kp-muted);
}
.kp-net-bssids-empty {
  padding: 10px 18px;
  font-size: 12px;
  color: var(--kp-faint);
}
.kp-bssid-row {
  gap: 10px;
  padding: 8px 18px;
  border-top: 1px solid var(--kp-line-3);
}
.kp-net-bssids-foot {
  padding: 8px 14px;
}
.kp-wifi-empty {
  padding: 22px 18px;
  font-size: 12.5px;
  color: var(--kp-faint);
  text-align: center;
  border-bottom: 1px solid var(--kp-line-3);
}
.kp-wifi-create {
  gap: 8px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--kp-line-2);
  background: var(--kp-surface-2);
}
.kp-wifi-input {
  border: 1px solid var(--kp-line);
  border-radius: 8px;
  padding: 7px 11px;
  font-family: 'IBM Plex Sans', sans-serif;
  font-size: 12.5px;
  color: var(--kp-ink);
  background: #fff;
  outline: none;
  min-width: 0;
  &:focus {
    border-color: var(--kp-accent);
  }
}
.kp-btn-soft {
  border: 1px solid var(--kp-accent-border);
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
  font-size: 11.5px;
}
.kp-btn-ghost {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12.5px;
}
@media (max-width: 640px) {
  .kp-net-head {
    flex-wrap: wrap;
  }
  .kp-mode-toggle {
    flex: 1 1 100%;
  }
  .kp-bssid-row {
    flex-wrap: wrap;
  }
}
</style>
