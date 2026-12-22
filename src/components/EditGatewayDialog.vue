<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">Edit gateway</div>
          <div class="kp-modal__sub">{{ gateway?.name }}</div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <div class="kp-modal__section">Details</div>
        <div class="q-mb-md">
          <label class="kp-flabel">Name</label>
          <input v-model="name" type="text" class="kp-input" placeholder="GW-NORTH-01" />
        </div>

        <div class="kp-modal__section q-mt-lg">Network</div>
        <div class="q-mb-md">
          <label class="kp-flabel" for="gateway-mode">Gateway mode</label>
          <select id="gateway-mode" v-model="meshMode" class="kp-input">
            <option value="wifi">WiFi only</option>
            <option value="mesh_wifi">Mesh + WiFi</option>
            <option value="mesh_only">Mesh only</option>
          </select>
          <div v-if="hasLeaves && meshMode !== 'mesh_wifi'" class="kp-modal__error q-mt-sm">
            Switch the connected satellites back to WiFi first.
          </div>
          <div v-if="meshMode !== 'wifi' && !gateway?.meshMode" class="kp-hint">
            Install mesh-capable firmware on both gateways before pairing.
          </div>
          <div v-if="meshMode === 'mesh_wifi'" class="kp-hint">
            Keep the WiFi uplink and relay up to four nearby gateways over ESP-NOW.
          </div>
        </div>
        <div v-if="meshMode === 'mesh_only'" class="q-mb-md">
          <label class="kp-flabel" for="gateway-relay">Preferred WiFi relay</label>
          <select id="gateway-relay" v-model="meshParent" class="kp-input">
            <option value="" disabled>Select a relay</option>
            <option v-for="hub in relays" :key="hub.id" :value="hub.id">
              {{ hub.name || hub.id }} · Channel {{ hub.meshChannel }}
            </option>
          </select>
          <div v-if="!relays.length" class="kp-modal__error q-mt-sm">
            Set another gateway to Mesh + WiFi and wait for it to report its channel.
          </div>
          <fieldset v-if="meshParent" class="backups q-mt-md">
            <legend class="kp-flabel">Backup relays (up to two)</legend>
            <label v-for="hub in backupOptions" :key="hub.id">
              <input
                v-model="meshBackups"
                type="checkbox"
                :value="hub.id"
                :disabled="meshBackups.length >= 2 && !meshBackups.includes(hub.id)"
              />
              {{ hub.name || hub.id }} · Ch {{ hub.meshChannel }}
              {{ hub.status === 'offline' ? ' · Offline' : '' }}
            </label>
            <label v-for="id in unavailable" :key="id">
              <input v-model="meshBackups" type="checkbox" :value="id" />
              {{ data.gatewayById(id)?.name || id }} · Unavailable, uncheck to remove
            </label>
            <div v-if="!canFailOver" class="kp-hint">
              Update the satellite and preferred relay firmware to enable failover.
            </div>
            <div v-else-if="!backupOptions.length" class="kp-hint">
              Add another Mesh + WiFi gateway with updated firmware and a free slot.
            </div>
          </fieldset>
          <div class="kp-hint">
            Changing relays requires a restart and saved WiFi to fetch new keys. During an outage
            this gateway switches automatically between paired relays. Enable MQTT on each relay for
            fast wakes. If all are lost, select WiFi only and hold BOOT for 2 seconds, releasing
            before 5 seconds.
          </div>
        </div>
        <div class="q-mb-md">
          <label class="kp-flabel">Static IP (blank = DHCP)</label>
          <input
            v-model="staticIp"
            type="text"
            class="kp-input kp-mono"
            placeholder="192.168.1.50"
            inputmode="numeric"
          />
          <div v-if="staticIp && !ipValid" class="kp-modal__error q-mt-sm">Not an IPv4 address</div>
          <div v-else class="kp-hint">
            Currently:
            {{ gateway?.staticIp ? `static ${gateway.staticIp}` : `DHCP ${gateway?.ip ?? ''}` }}
          </div>
        </div>
        <label class="row items-center no-wrap q-mb-md" style="gap: 8px; cursor: pointer">
          <input v-model="staticAfterFirstIp" type="checkbox" />
          <span class="kp-flabel" style="margin: 0">
            Keep first DHCP address as static (per network)
          </span>
        </label>
        <div class="q-mb-md">
          <label class="kp-flabel">Antenna</label>
          <select v-model="antenna" class="kp-input">
            <option value="internal">Internal</option>
            <option value="external">External</option>
          </select>
          <div class="kp-hint">Only affects boards with an RF switch (e.g. XIAO ESP32-C6).</div>
        </div>

        <div class="kp-modal__section q-mt-lg">Logging</div>
        <div class="q-mb-md">
          <label class="kp-flabel">BLE transmission logging</label>
          <select v-model="bleTxLog" class="kp-input">
            <option value="default">Fleet default</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
          <div class="kp-hint">Per-frame [tx]/[rx] trace in this gateway's log.</div>
        </div>

        <div class="row justify-end q-gutter-sm q-mt-md">
          <q-btn
            flat
            no-caps
            class="kp-btn-ghost"
            label="Cancel"
            :disable="busy"
            @click="open = false"
          />
          <q-btn
            unelevated
            no-caps
            color="primary"
            :loading="busy"
            :disable="!complete"
            label="Save gateway"
            @click="save"
          />
        </div>
      </div>
    </div>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { updateGateway } from '@/services/gateways';

const props = defineProps<{ gatewayId: string }>();
const open = defineModel<boolean>({ default: false });

const $q = useQuasar();
const data = useDataStore();

const name = ref('');
const meshMode = ref<'wifi' | 'mesh_wifi' | 'mesh_only'>('wifi');
const meshParent = ref('');
const meshBackups = ref<string[]>([]);
watch(meshParent, (parent) => {
  meshBackups.value = meshBackups.value.filter((id) => id !== parent);
});
const staticIp = ref('');
const staticAfterFirstIp = ref(false);
const antenna = ref<'internal' | 'external'>('external');
const bleTxLog = ref<'default' | 'on' | 'off'>('default');
const busy = ref(false);

const gateway = computed(() => data.gatewayById(props.gatewayId));

function usesRelay(g: NonNullable<typeof gateway.value>, id: string) {
  return (
    g.settings?.meshParent === id ||
    g.settings?.meshBackups?.includes(id) ||
    g.meshVia === id ||
    g.meshLinkParents?.includes(id)
  );
}
function leafCount(id: string) {
  return data.gateways.filter((g) => usesRelay(g, id)).length;
}
const hasLeaves = computed(() => leafCount(props.gatewayId) > 0);
const relays = computed(() =>
  data.gateways.filter(
    (g) =>
      g.id !== props.gatewayId &&
      g.meshMode === 'mesh_wifi' &&
      g.meshChannel &&
      g.settings?.meshMode === 'mesh_wifi' &&
      ((gateway.value && usesRelay(gateway.value, g.id)) ||
        (g.status !== 'offline' && leafCount(g.id) < 4)),
  ),
);

const canFailOver = computed(
  () =>
    gateway.value?.meshFailover &&
    relays.value.some((g) => g.id === meshParent.value && g.meshFailover),
);
const backupOptions = computed(() =>
  canFailOver.value ? relays.value.filter((g) => g.id !== meshParent.value && g.meshFailover) : [],
);
const unavailable = computed(() =>
  meshBackups.value.filter((id) => !backupOptions.value.some((g) => g.id === id)),
);
const ipValid = computed(() =>
  /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(staticIp.value.trim()),
);
const complete = computed(
  () =>
    !!name.value.trim() &&
    (!staticIp.value.trim() || ipValid.value) &&
    (!hasLeaves.value || meshMode.value === 'mesh_wifi') &&
    (meshMode.value !== 'mesh_only' ||
      (relays.value.some((g) => g.id === meshParent.value) &&
        meshBackups.value.length <= 2 &&
        !unavailable.value.length)),
);

// Prefill from the gateway each time the dialog opens. `immediate` covers the
// first open, since the dialog mounts (v-if) with `open` already true and a
// plain watcher would miss that initial state.
watch(
  open,
  (v) => {
    if (!v) return;
    name.value = gateway.value?.name ?? '';
    meshMode.value = gateway.value?.settings?.meshMode ?? 'wifi';
    meshBackups.value = [...(gateway.value?.settings?.meshBackups ?? [])];
    meshParent.value = gateway.value?.settings?.meshParent ?? '';
    staticIp.value = gateway.value?.settings?.staticIp ?? '';
    staticAfterFirstIp.value = gateway.value?.settings?.staticAfterFirstIp ?? false;
    antenna.value = gateway.value?.settings?.antenna ?? 'external';
    const ble = gateway.value?.settings?.bleTxLog;
    bleTxLog.value = ble === undefined ? 'default' : ble ? 'on' : 'off';
  },
  { immediate: true },
);

async function save() {
  if (!complete.value || busy.value) return;
  busy.value = true;
  try {
    await updateGateway(props.gatewayId, {
      name: name.value.trim(),
      settings: {
        meshMode: meshMode.value,
        ...(meshMode.value === 'mesh_only'
          ? { meshParent: meshParent.value, meshBackups: meshBackups.value }
          : {}),
        staticIp: staticIp.value.trim(),
        staticAfterFirstIp: staticAfterFirstIp.value,
        antenna: antenna.value,
        // 'default' omits the key; updateGateway writes `settings` wholesale, so
        // that clears any previous override back to the fleet-wide value.
        ...(bleTxLog.value !== 'default' ? { bleTxLog: bleTxLog.value === 'on' } : {}),
      },
    });
    $q.notify({ type: 'positive', message: `Gateway updated` });
    open.value = false;
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not update gateway',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped lang="scss">
.backups {
  border: 0;
  padding: 0;
  margin-inline: 0;
}
.backups label {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-block: 4px;
}
.kp-modal {
  width: 480px;
  max-width: 92vw;
  max-height: 88vh;
  overflow-y: auto;
  background: #fff;
  border-radius: 14px;
}
.kp-modal__head {
  gap: 12px;
  padding: 18px 22px;
  border-bottom: 1px solid var(--kp-line-2);
}
.kp-modal__title {
  font-weight: 600;
  font-size: 15px;
}
.kp-modal__sub {
  font-size: 11.5px;
  color: var(--kp-faint);
}
.kp-modal__close {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  background: var(--kp-line-3);
  color: var(--kp-muted);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  font-size: 16px;
  &:hover {
    background: #e9e2d6;
  }
}
.kp-modal__section {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--kp-muted);
  text-transform: uppercase;
  margin-bottom: 10px;
}
.kp-flabel {
  display: block;
  font-size: 11px;
  color: var(--kp-muted);
  margin-bottom: 6px;
}
.kp-input {
  width: 100%;
  padding: 9px 12px;
  border: 1px solid var(--kp-line);
  border-radius: 8px;
  font-family: 'IBM Plex Sans', sans-serif;
  font-size: 13px;
  outline: none;
  &:focus {
    border-color: var(--kp-accent-border);
  }
}
.kp-hint {
  font-size: 11px;
  color: var(--kp-faint);
  margin-top: 6px;
}
.kp-modal__error {
  background: var(--kp-red-soft);
  border: 1px solid var(--kp-red);
  border-radius: 9px;
  padding: 11px 14px;
  font-size: 12px;
  color: var(--kp-red);
}
.kp-btn-ghost {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12.5px;
}
</style>
