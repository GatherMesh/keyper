<template>
  <div>
    <div class="row items-center justify-between q-mb-md">
      <div class="text-weight-medium">{{ graph ? 'Gateway Graph' : 'Gateways' }}</div>
      <div class="row q-gutter-xs">
        <q-btn dense flat no-caps icon="view_list" label="List" :aria-pressed="!graph"
          :color="graph ? 'grey-7' : 'primary'" @click="setGraph(false)" />
        <q-btn dense flat no-caps icon="account_tree" label="Graph" :aria-pressed="graph"
          :color="graph ? 'primary' : 'grey-7'" @click="setGraph(true)" />
      </div>
    </div>
    <GatewayGraph
      v-if="graph"
      :gateways="graphGateways"
      :locks="graphLocks"
      @open="open"
      @open-lock="openLock"
    />
    <div v-else class="kp-card overflow-hidden">
    <div class="kp-tablescroll">
    <div class="kp-gwtbl kp-gwtbl--head">
      <div>Gateway</div>
      <div class="kp-sm-hide">Connection</div>
      <div class="kp-sm-hide">IP address</div>
      <div class="text-right kp-sm-hide">Locks</div>
      <div class="text-right kp-sm-hide">Signal</div>
      <div class="text-right kp-sm-hide">Uptime</div>
      <div class="text-right">Last seen</div>
      <div class="text-right">Status</div>
    </div>
    <div v-for="g in rows" :key="g.id" class="kp-gwtbl kp-row" @click="open(g.id)">
      <div class="row items-center no-wrap" style="gap: 10px">
        <span class="kp-gwicon"><q-icon name="router" size="15px" /></span>
        <div class="kp-mono text-weight-medium" style="overflow-wrap: anywhere">{{ g.name }}</div>
      </div>
      <div class="kp-gw-mode">{{ gatewayConnection(g) }}</div>
      <div class="kp-mono kp-sm-hide" style="font-size: 11.5px; color: var(--kp-ink-2)">{{ g.meshVia ? '—' : g.ip }}</div>
      <div class="text-right kp-mono kp-sm-hide" style="color: var(--kp-ink-2)">{{ g.lockCount }}</div>
      <div
        class="kp-mono row items-center justify-end no-wrap kp-sm-hide"
        style="font-size: 11.5px; color: var(--kp-ink-2); gap: 6px"
      >
        <template v-if="g.status === 'offline' || !(g.rssi < 0)">—</template>
        <template v-else>
          {{ g.rssi }} dBm
          <KpSignalBars :rssi="g.rssi" />
        </template>
      </div>
      <div class="text-right kp-mono kp-sm-hide" style="font-size: 11.5px; color: var(--kp-ink-2)">
        {{ g.up }}
      </div>
      <div class="text-right kp-mono" style="font-size: 11.5px; color: var(--kp-muted)">
        {{ relativeTime(g.lastSeen, now) }}
      </div>
      <div class="text-right"><KpStatusInline :status="g.status" /></div>
    </div>
    </div>
    </div>

    <!-- ── Gateway config ────────────────────────────────────────────── -->
    <div class="kp-card q-pa-lg q-mt-md" style="max-width: 560px">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 4px">Gateway config</div>
      <div style="font-size: 12px; color: var(--kp-muted); margin-bottom: 16px">
        Fleet-wide loop timing, fetched by every gateway from
        <code class="kp-mono">GET /gateway-config</code> and applied without a re-flash.
      </div>
      <div class="row q-col-gutter-md">
        <div class="col-6">
          <label class="kp-flabel">Backend poll interval (seconds)</label>
          <input
            v-model.number="pollSeconds"
            type="number"
            min="1"
            class="kp-input"
            placeholder="15"
          />
        </div>
        <div class="col-6">
          <label class="kp-flabel">Ops per lock per job</label>
          <input
            v-model.number="opsPerJob"
            type="number"
            min="1"
            class="kp-input"
            placeholder="10"
          />
        </div>
        <div class="col-6">
          <label class="kp-flabel">Claim floor (dBm)</label>
          <input
            v-model.number="claimRssiFloor"
            type="number"
            max="-1"
            class="kp-input"
            placeholder="-90"
          />
        </div>
      </div>
      <div class="q-mt-md">
        <q-toggle
          v-model="bleTxLog"
          dense
          size="sm"
          label="BLE transmission logging"
        />
        <div style="font-size: 11.5px; color: var(--kp-faint); margin-top: 4px">
          Logs BLE commands and response status for troubleshooting. Older firmware may
          log decrypted data, including credentials. Keep this off until gateways are updated.
        </div>
      </div>
      <div style="font-size: 11.5px; color: var(--kp-faint); margin-top: 10px">
        The poll interval controls how often polling gateways check for work. MQTT gateways
        check in every minute and when notified of new work. Gateways pick up a
        change within their own refresh cycle (a few minutes), not instantly. Ops per lock per
        job caps how many queued ops one claim hands over (enforced server-side, applies within
        a minute) — a longer backlog drains in batches across successive polls. Claim floor is
        the weakest sighting at which a gateway is handed a lock's queued ops (server-side,
        applies within a minute): lower it (e.g. -95) when a lock is heard but never serviced,
        raise it when gateways are given jobs and then fail to connect. Locks heard below it
        still appear on the gateway's page, marked "below floor".
      </div>
      <div class="row q-pt-md">
        <q-btn
          unelevated
          no-caps
          color="primary"
          label="Save configuration"
          :loading="savingConfig"
          @click="saveConfig"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useTimestamp } from '@vueuse/core';
import GatewayGraph from '@/components/GatewayGraph.vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuasar } from 'quasar';
import { storeToRefs } from 'pinia';
import { useDataStore } from '@/stores/data';
import { gatewayConnection, relativeTime } from '@/utils/format';
import { gatewayConfig as gatewayConfigDefaults } from '@/data/access-control';
import { updateGatewayConfig } from '@/services/gateway-config';
import KpStatusInline from '@/components/KpStatusInline.vue';
import KpSignalBars from '@/components/KpSignalBars.vue';

const $q = useQuasar();
const router = useRouter();
const route = useRoute();
const graph = computed(() => route.query.view === 'graph');
function setGraph(show: boolean) {
  void router.replace({ query: { ...route.query, view: show ? 'graph' : undefined } });
}
const data = useDataStore();
const now = useTimestamp({ interval: 1000 });
const rows = computed(() =>
  data.gateways.map((g) => ({
    ...g,
    lockCount: data.locksSeenByGateway(g).length,
  })),
);
const open = (id: string) => router.push({ name: 'gateway', params: { id }, query: graph.value ? { view: 'graph' } : {} });
const openLock = (id: string) => router.push({ name: 'lock', params: { id } });

const graphLocks = computed(() =>
  data.locks
    .filter((l) => !l.static && (l.adopted !== false || l.settingMode !== false))
    .map((lock) => {
      const sightings = data.lockStateById(lock.id)?.sightings ?? {};
      const reported = data.gateways.flatMap((g) => {
        const sighting = sightings[g.id];
        if (!sighting?.at) return [];
        const recent = data.isRecentSighting(sighting.at);
        return [
          {
            gatewayId: g.id,
            rssi: sighting.rssi,
            time: sighting.at.toDate().getTime(),
            recent,
            stale: !recent || g.status === 'offline' || lock.status === 'offline',
          },
        ];
      });
      // Place the lock near its strongest available gateway. Keep all recent
      // sightings, or its most recent historical route when none are current.
      const recent = reported
        .filter((s) => s.recent)
        .sort(
          (a, b) =>
            Number(a.stale) - Number(b.stale) || b.rssi - a.rssi || a.gatewayId.localeCompare(b.gatewayId),
        );
      if (recent.length) return { lock, connections: recent };
      const last = reported.sort((a, b) => b.time - a.time)[0];
      if (last) return { lock, connections: [last] };
      const assigned = data.gateways.find((g) => g.name === lock.gateway);
      return {
        lock,
        connections: assigned ? [{ gatewayId: assigned.id, rssi: null, stale: true }] : [],
      };
    }),
);
const graphGateways = computed(() => {
  const counts = new Map<string, number>();
  for (const { connections } of graphLocks.value) {
    for (const { gatewayId } of connections) {
      counts.set(gatewayId, (counts.get(gatewayId) ?? 0) + 1);
    }
  }
  return data.gateways.map((g) => ({ ...g, lockCount: counts.get(g.id) ?? 0 }));
});

// ── Gateway config (scan + poll cadence) ────────────────────────────
// Layer the stored doc over the defaults so the form has sane values before
// it streams in, then edit in seconds (Firestore/the API store milliseconds).
const { gatewayConfig } = storeToRefs(data);
const gwConfig = computed(() => ({ ...gatewayConfigDefaults, ...gatewayConfig.value }));
const pollSeconds = ref(gwConfig.value.pollIntervalMs / 1000);
const bleTxLog = ref(gwConfig.value.bleTxLog);
const opsPerJob = ref(gwConfig.value.opsPerJob);
const claimRssiFloor = ref(gwConfig.value.claimRssiFloor);
watch(gwConfig, (c) => {
  pollSeconds.value = c.pollIntervalMs / 1000;
  bleTxLog.value = c.bleTxLog;
  opsPerJob.value = c.opsPerJob;
  claimRssiFloor.value = c.claimRssiFloor;
});

const savingConfig = ref(false);
async function saveConfig() {
  if (!(pollSeconds.value > 0) || !(opsPerJob.value >= 1)) {
    $q.notify({ type: 'negative', message: 'Intervals and ops per job must be at least 1' });
    return;
  }
  if (!(claimRssiFloor.value < 0)) {
    $q.notify({ type: 'negative', message: 'Claim floor is a negative dBm value, e.g. -90' });
    return;
  }
  savingConfig.value = true;
  try {
    await updateGatewayConfig({
      pollIntervalMs: Math.round(pollSeconds.value * 1000),
      bleTxLog: bleTxLog.value,
      opsPerJob: Math.floor(opsPerJob.value),
      claimRssiFloor: Math.round(claimRssiFloor.value),
    });
    $q.notify({ type: 'positive', message: 'Gateway config saved' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not save gateway config',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    savingConfig.value = false;
  }
}
</script>

<style scoped lang="scss">
.kp-flabel {
  display: block;
  font-size: 11.5px;
  color: var(--kp-muted);
  margin-bottom: 6px;
}
.kp-input {
  width: 100%;
  padding: 9px 12px;
  border: 1px solid var(--kp-line);
  border-radius: 8px;
  font-size: 12px;
  background: var(--kp-surface);
  color: var(--kp-ink);
  outline: none;
  transition:
    border-color 0.15s,
    box-shadow 0.15s;
}
.kp-input:focus {
  border-color: var(--kp-accent);
  box-shadow: 0 0 0 3px var(--kp-accent-border);
}
.kp-gwtbl {
  display: grid;
  grid-template-columns: 1.5fr minmax(84px, 1fr) minmax(108px, 1.2fr) 0.6fr 1fr 0.8fr 0.9fr 0.8fr;
  column-gap: 10px;
  padding: 13px 18px;
  align-items: center;
  border-bottom: 1px solid var(--kp-line-3);
  font-size: 12px;
}
.kp-gw-mode {
  color: var(--kp-ink-2);
  font-size: 11.5px;
}
.kp-gwtbl--head {
  background: var(--kp-surface-2);
  border-bottom: 1px solid var(--kp-line);
  padding: 11px 18px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--kp-muted);
  text-transform: uppercase;
}
.kp-gwicon {
  width: 30px;
  height: 30px;
  flex: none;
  border-radius: 8px;
  background: #f0ebe1;
  color: #8a7f6b;
  display: flex;
  align-items: center;
  justify-content: center;
}
@media (max-width: 760px) {
  .kp-gwtbl {
    grid-template-columns: 1fr auto auto;
    column-gap: 14px;
    padding: 11px 14px;
  }
  .kp-gw-mode {
    grid-area: 2 / 1;
    margin-left: 40px;
    color: var(--kp-muted);
  }
  .kp-sm-hide {
    display: none;
  }
}
</style>
