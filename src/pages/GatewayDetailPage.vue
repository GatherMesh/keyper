<template>
  <div v-if="gateway">
    <KpBackLink label="All gateways" @click="router.push({ name: 'gateways', query: route.query.view === 'graph' ? { view: 'graph' } : {} })" />
    <div class="kp-detail-grid">
      <div class="column q-gutter-md">
        <!-- Header -->
        <div class="kp-card q-pa-lg">
          <div class="row items-center no-wrap" style="gap: 14px">
            <span class="kp-gw-hero"><q-icon name="router" size="20px" /></span>
            <div class="col">
              <div class="kp-mono" style="font-size: 17px; font-weight: 600">
                {{ gateway.name }}
              </div>
              <div style="font-size: 12px; color: var(--kp-faint)">
                {{ gateway.meshVia ? 'Mesh only' : gateway.meshMode === 'mesh_wifi' ? 'Mesh + WiFi' : 'WiFi gateway' }}
              </div>
            </div>
            <span class="kp-statuschip" :style="{ color: st.color, background: st.bg }">
              <span class="kp-dot" :style="{ background: st.dot }" />{{ st.label }}
            </span>
            <q-btn
              flat
              round
              dense
              size="sm"
              icon="edit"
              class="kp-gw-edit"
              @click="editOpen = true"
            >
              <q-tooltip>Edit gateway</q-tooltip>
            </q-btn>
          </div>
        </div>

        <!-- Locks on this gateway -->
        <div class="kp-card overflow-hidden">
          <div class="kp-section-head">
            <div>Locks on this gateway ({{ gwLocks.length }})</div>
          </div>
          <div
            v-for="l in gwLocks"
            :key="l.id"
            class="kp-row kp-gwlock row items-center no-wrap"
            @click="router.push({ name: 'lock', params: { id: l.id } })"
          >
            <span class="kp-lockicon"><q-icon name="lock" size="14px" /></span>
            <div class="col">
              <div class="text-weight-medium" style="font-size: 12.5px">{{ l.name }}</div>
              <div class="kp-mono" style="font-size: 10.5px; color: var(--kp-faint)">
                {{ l.mac }}
              </div>
            </div>
            <div
              class="kp-mono row items-center justify-end no-wrap"
              style="font-size: 11px; color: var(--kp-muted); gap: 6px"
            >
              <template v-if="l.status === 'offline' || l.rssi == null">—</template>
              <template v-else>
                {{ l.rssi }} dBm
                <KpSignalBars :rssi="l.rssi" />
                <span v-if="l.rssi < claimRssiFloor" style="color: var(--kp-amber)">below floor</span>
              </template>
            </div>
            <KpStatusInline :status="l.status" />
          </div>
        </div>

        <!-- Logging: the gateway's serial log, uploaded every ~30s -->
        <div class="kp-card overflow-hidden">
          <div class="kp-section-head">
            <div>Logging</div>
            <div class="row items-center no-wrap" style="gap: 10px">
              <span style="font-size: 11px; color: var(--kp-faint)">{{ logStatus }}</span>
              <q-btn
                flat
                dense
                no-caps
                size="sm"
                icon="download"
                label="Download"
                :disable="!logLines.length"
                class="kp-log-btn"
                @click="downloadLog"
              />
            </div>
          </div>
          <!-- The Last seen clock ticks every second. Only render the log on upload. -->
          <div ref="logBox" v-memo="[logLines]" class="kp-log" @scroll="onLogScroll">
            <div v-if="!logLines.length" class="kp-log__empty">
              No log uploaded yet — a gateway ships its buffered log every 30 seconds.
            </div>
            <div v-for="(line, i) in logLines" :key="i" class="kp-log__line">{{ line }}</div>
          </div>
        </div>
      </div>

      <div class="column q-gutter-md">
        <KpMetaList title="Connection" mono :items="meta" />
        <GatewayServerProfile :key="gateway.id" :gateway="gateway" />

        <div class="kp-card q-pa-md">
          <div class="kp-meta__title">Job delivery</div>
          <q-select
            label="MQTT access"
            :model-value="gateway.mqttApiKeyId ?? null"
            :options="mqttOptions"
            emit-value
            map-options
            dense
            outlined
            options-dense
            :disable="savingMqtt || !!gateway.meshVia"
            :loading="savingMqtt"
            @update:model-value="onPickMqttKey"
          />
          <div v-if="gateway.meshVia" class="kp-fwnote kp-fwnote--muted">
            Polling through the relay. Switch to WiFi for MQTT and firmware updates.
          </div>
          <div v-else class="kp-fwnote kp-fwnote--muted">
            Select the API key already installed on this gateway. The gateway falls back to
            polling when MQTT is unavailable.
          </div>
        </div>

        <!-- Firmware: pin this gateway to a catalog version (OTA) -->
        <div class="kp-card q-pa-md">
          <div class="kp-meta__title">Firmware</div>
          <div class="row items-baseline justify-between q-mb-xs" style="font-size: 12px">
            <span style="color: var(--kp-muted)">Running</span>
            <span class="kp-mono">{{ gateway.fw || '—' }}</span>
          </div>
          <label class="kp-flabel">Target version</label>
          <q-select
            :model-value="fwTarget"
            :options="fwOptions"
            emit-value
            map-options
            dense
            outlined
            options-dense
            :disable="!gateway.board || savingFw || !!gateway.meshVia"
            :loading="savingFw"
            @update:model-value="onPickFw"
          />
          <div class="kp-fwnote" :class="`kp-fwnote--${fwState.tone}`">{{ fwState.text }}</div>
        </div>

        <div class="kp-card q-pa-md">
          <div class="kp-meta__title">Actions</div>
          <div class="column q-gutter-xs">
            <q-btn
              unelevated
              no-caps
              align="left"
              class="kp-btn-plain"
              :label="opQueued('check_config') ? 'Config check queued…' : 'Check config now'"
              :disable="opQueued('check_config')"
              @click="queueOp('check_config')"
            >
              <q-tooltip>Re-fetch WiFi networks, settings, antenna and firmware now</q-tooltip>
            </q-btn>
            <q-btn
              unelevated
              no-caps
              align="left"
              class="kp-btn-plain"
              :label="opQueued('reboot') ? 'Reboot queued…' : 'Reboot gateway'"
              :disable="opQueued('reboot')"
              @click="queueOp('reboot')"
            />
            <q-btn
              unelevated
              no-caps
              align="left"
              class="kp-btn-plain"
              :label="opQueued('factory_reset') ? 'Factory reset queued…' : 'Factory reset gateway'"
              :disable="opQueued('factory_reset')"
              @click="confirmFactoryReset"
            >
              <q-tooltip>
                Wipes WiFi, name and API key off the device and reboots it into the setup
                portal. Offline gateway? Hold its BOOT button 5s, then release.
              </q-tooltip>
            </q-btn>
            <q-btn
              unelevated
              no-caps
              align="left"
              class="kp-btn-plain"
              label="Edit gateway"
              @click="editOpen = true"
            />
            <q-btn
              unelevated
              no-caps
              align="left"
              class="kp-btn-danger"
              label="Delete gateway"
              @click="deleteOpen = true"
            />
          </div>
        </div>
      </div>
    </div>

    <EditGatewayDialog v-model="editOpen" :gateway-id="gateway.id" />
    <DeleteGatewayDialog
      v-model="deleteOpen"
      :gateway-id="gateway.id"
      @deleted="router.push({ name: 'gateways', query: route.query.view === 'graph' ? { view: 'graph' } : {} })"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import { useTimestamp } from '@vueuse/core';
import { useRoute, useRouter } from 'vue-router';
import { useQuasar } from 'quasar';
import type { Timestamp } from 'firebase/firestore';
import { useDataStore } from '@/stores/data';
import { queueGatewayOp, setGatewayFirmwareTarget, setGatewayMqttKey } from '@/services/gateways';
import { gatewayConfig as gatewayConfigDefaults, type GatewayOpAction } from '@/data/access-control';
import { subscribeGatewayLogs } from '@/services/gateway-logs';
import { gatewayConnection, relativeTime, statusOf } from '@/utils/format';
import KpBackLink from '@/components/KpBackLink.vue';
import KpMetaList from '@/components/KpMetaList.vue';
import KpStatusInline from '@/components/KpStatusInline.vue';
import KpSignalBars from '@/components/KpSignalBars.vue';
import GatewayServerProfile from '@/components/GatewayServerProfile.vue';
import EditGatewayDialog from '@/components/EditGatewayDialog.vue';
import DeleteGatewayDialog from '@/components/DeleteGatewayDialog.vue';

const route = useRoute();
const router = useRouter();
const $q = useQuasar();
const data = useDataStore();
const editOpen = ref(false);
const deleteOpen = ref(false);

const gateway = computed(() => data.gatewayById(route.params.id as string));
const now = useTimestamp({ interval: 1000 });

const savingMqtt = ref(false);
const mqttOptions = computed(() => [
  { label: 'Polling only', value: null },
  ...data.apiKeys.map((k) => ({ label: `${k.name} (${k.prefix}…)`, value: k.id })),
  ...(gateway.value?.mqttApiKeyId && !data.apiKeys.some((k) => k.id === gateway.value?.mqttApiKeyId)
    ? [{ label: 'Key unavailable', value: gateway.value.mqttApiKeyId }]
    : []),
]);
async function onPickMqttKey(keyId: string | null) {
  const g = gateway.value;
  if (!g || savingMqtt.value || (g.mqttApiKeyId ?? null) === keyId) return;
  savingMqtt.value = true;
  try {
    await setGatewayMqttKey(g.id, keyId);
    $q.notify({ type: 'positive', message: 'Job delivery saved. Config check queued.' });
  } catch (e) {
    $q.notify({ type: 'negative', message: 'Could not update job delivery', caption: String(e) });
  } finally {
    savingMqtt.value = false;
  }
}

// ── Firmware pinning (OTA) ──────────────────────────────────────────────────
// The dropdown offers versions published for THIS gateway's board (self-reported
// telemetry), plus "Not pinned". Picking one writes gateways/{id}.fwTarget; the
// gateway converges to it on its next OTA check (upgrade or rollback).
const savingFw = ref(false);
const fwTarget = computed(() => gateway.value?.fwTarget ?? null);
const fwOptions = computed(() => {
  const board = gateway.value?.board;
  const versions = data.firmwareImages
    .filter((f) => f.board === board)
    .map((f) => ({ label: f.notes ? `${f.version} · ${f.notes}` : f.version, value: f.version }));
  return [{ label: 'Not pinned (stay on current)', value: null }, ...versions];
});
// The line under the dropdown: what will happen given running vs. pinned version.
const fwState = computed<{ text: string; tone: 'muted' | 'pending' | 'ok' | 'failed' }>(() => {
  const g = gateway.value;
  if (!g?.board) return { text: 'Waiting for the gateway to report its board…', tone: 'muted' };
  const target = g.fwTarget;
  if (!target && g.fwFailed) {
    return {
      text: `${g.fwFailed.version} failed to boot (${g.fwFailed.at.toDate().toLocaleString()}) — rolled back to ${g.fw ?? 'the previous image'} and unpinned.`,
      tone: 'failed',
    };
  }
  if (!target) return { text: 'Not pinned — the gateway keeps its current firmware.', tone: 'muted' };
  if (target === g.fw) return { text: `On target (${target}).`, tone: 'ok' };
  return { text: `Pending — will flash ${target} within a few minutes.`, tone: 'pending' };
});
async function onPickFw(version: string | null) {
  const g = gateway.value;
  if (!g || savingFw.value || version === (g.fwTarget ?? null)) return;
  savingFw.value = true;
  try {
    await setGatewayFirmwareTarget(g.id, version);
    $q.notify({
      type: 'positive',
      message: version ? `Pinned to ${version}` : 'Firmware pin cleared',
    });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not set firmware target',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    savingFw.value = false;
  }
}
// ── Gateway ops ─────────────────────────────────────────────────────────────
// Queued onto gateways/{id}.pendingOps; the device picks them up on its next
// /jobs poll (~15s) and the backend clears the queue on delivery — so "queued…"
// resolves itself once the gateway has the op.
const OP_LABEL: Record<GatewayOpAction, string> = {
  reboot: 'Reboot',
  check_config: 'Config check',
  factory_reset: 'Factory reset',
};
const opQueued = (action: GatewayOpAction) =>
  gateway.value?.pendingOps?.includes(action) ?? false;
async function queueOp(action: GatewayOpAction) {
  const g = gateway.value;
  if (!g || opQueued(action)) return;
  try {
    await queueGatewayOp(g.id, action);
    $q.notify({ type: 'positive', message: `${OP_LABEL[action]} queued — picked up on the next poll` });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not queue the gateway op',
      caption: e instanceof Error ? e.message : String(e),
    });
  }
}

function confirmFactoryReset() {
  $q.dialog({
    title: 'Factory reset this gateway?',
    message:
      'It will wipe its WiFi networks, name and API key and reboot into the setup portal. ' +
      'Someone must be on site to re-provision it. Its record here is kept.',
    cancel: true,
    ok: { label: 'Factory reset', color: 'negative', unelevated: true, noCaps: true },
  }).onOk(() => void queueOp('factory_reset'));
}

// ── Logging ─────────────────────────────────────────────────────────────────
// The gateway tees its serial output into a RAM buffer and POSTs it to
// /gateway-logs every 30s; each upload is one doc under gateways/{id}/logs. We
// stream the recent batches and render them like a terminal — pinned to the
// bottom unless the reader has scrolled up to look at something.
const logLines = ref<string[]>([]);
const lastUploadAt = ref<Timestamp | null>(null);
const logBox = ref<HTMLElement | null>(null);
const pinnedToBottom = ref(true);
let stopLogs: (() => void) | null = null;

const logStatus = computed(() => {
  if (!logLines.value.length) return 'waiting for first upload';
  const when = lastUploadAt.value ? relativeTime(lastUploadAt.value, now.value) : 'unknown';
  return `${logLines.value.length} lines · updated ${when}`;
});

function onLogScroll() {
  const el = logBox.value;
  if (!el) return;
  pinnedToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
}

watch(
  () => gateway.value?.id,
  (id) => {
    stopLogs?.();
    stopLogs = null;
    logLines.value = [];
    lastUploadAt.value = null;
    if (!id) return;
    stopLogs = subscribeGatewayLogs(id, (log) => {
      logLines.value = log.lines;
      lastUploadAt.value = log.lastUploadAt;
      if (pinnedToBottom.value) {
        void nextTick(() => {
          const el = logBox.value;
          if (el) el.scrollTop = el.scrollHeight;
        });
      }
    });
  },
  { immediate: true },
);
onUnmounted(() => stopLogs?.());

function downloadLog() {
  const g = gateway.value;
  if (!g) return;
  const blob = new Blob([logLines.value.join('\n') + '\n'], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${g.id}-log.txt`;
  a.click();
  URL.revokeObjectURL(url);
}

const st = computed(() => statusOf(gateway.value?.status ?? 'online'));
// Each lock's signal is per-gateway: the RSSI *this* gateway hears it at lives
// in `lockState.sightings[gw.id]`, not the lock's generic stored `rssi` (which
// is 0/absent on live-adopted locks). Prefer the sighting, fall back to stored.
const gwLocks = computed(() => {
  const gw = gateway.value;
  if (!gw) return [];
  return data.locksSeenByGateway(gw).map((l) => {
    const sighting = data.lockStates.find((s) => s.id === l.id)?.sightings?.[gw.id];
    return { ...l, rssi: sighting?.rssi ?? l.rssi };
  });
});
// A lock heard below the claim floor is listed (every sighting is recorded) but
// never handed jobs — flag it, so "heard but never serviced" is obvious here.
const claimRssiFloor = computed(
  () => data.gatewayConfig?.claimRssiFloor ?? gatewayConfigDefaults.claimRssiFloor,
);

const meta = computed(() => {
  const g = gateway.value;
  if (!g) return [];
  return [
    { k: 'Mode', v: gatewayConnection(g) },
    { k: 'Last seen', v: relativeTime(g.lastSeen, now.value) },
    ...(g.meshVia ? [{ k: 'Relay', v: data.gatewayById(g.meshVia)?.name || g.meshVia }]
      : [{ k: 'IP address', v: g.ip }]),
    { k: 'MAC address', v: g.mac ?? '—' },
    ...(g.meshVia ? [] : [{ k: 'WiFi SSID', v: g.ssid }]),
    ...(g.meshChannel ? [{ k: 'Channel', v: String(g.meshChannel) }] : []),
    {
      k: 'Signal',
      v: g.status === 'offline' || !(g.rssi < 0) ? '—' : `${g.rssi} dBm`,
      rssi: g.status === 'offline' ? null : g.rssi,
    },
    { k: 'Firmware', v: g.fw },
    { k: 'Board', v: g.board ?? '—' },
    { k: 'Uptime', v: g.up },
  ];
});
</script>

<style scoped lang="scss">
.kp-detail-grid {
  display: grid;
  grid-template-columns: 1fr 330px;
  gap: 16px;
}
.kp-meta__title {
  font-weight: 600;
  font-size: 13px;
  margin-bottom: 13px;
}
.kp-flabel {
  display: block;
  font-size: 11px;
  color: var(--kp-muted);
  margin-bottom: 6px;
}
.kp-fwnote {
  font-size: 11px;
  margin-top: 8px;
  color: var(--kp-faint);
  &--pending {
    color: #a9741f;
  }
  &--ok {
    color: #3f7a55;
  }
  &--failed {
    color: #b3423a;
  }
}
.kp-gw-hero {
  width: 44px;
  height: 44px;
  flex: none;
  border-radius: 10px;
  background: var(--kp-sidebar);
  color: var(--kp-accent-mint);
  display: flex;
  align-items: center;
  justify-content: center;
}
.kp-statuschip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  padding: 5px 11px;
  border-radius: 7px;
  white-space: nowrap;
}
.kp-statuschip .kp-dot {
  width: 7px;
  height: 7px;
}
.kp-log {
  max-height: 380px;
  overflow: auto;
  padding: 12px 18px;
  background: var(--kp-sidebar);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  line-height: 1.55;
}
.kp-log__line {
  white-space: pre-wrap;
  word-break: break-word;
  color: rgba(255, 255, 255, 0.8);
}
.kp-log__empty {
  font-size: 11.5px;
  color: var(--kp-faint);
}
.kp-log-btn {
  font-size: 11px;
  color: var(--kp-muted);
}
.kp-gwlock {
  gap: 12px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--kp-line-3);
}
.kp-lockicon {
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 7px;
  background: #f0ebe1;
  color: #8a7f6b;
  display: flex;
  align-items: center;
  justify-content: center;
}
.kp-btn-plain {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12px;
}
.kp-btn-danger {
  border: 1px solid #ecd6d0;
  background: #fff;
  color: #b14a38;
  font-size: 12px;
}
@media (max-width: 900px) {
  .kp-detail-grid {
    grid-template-columns: 1fr;
  }
}
</style>
