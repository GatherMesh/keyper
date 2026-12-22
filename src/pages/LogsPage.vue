<template>
  <div>
    <!-- Filter bar -->
    <div class="kp-card kp-filterbar row items-center q-mb-md">
      <!-- Time range segmented -->
      <div class="kp-seg row no-wrap">
        <div
          v-for="t in timeRanges"
          :key="t.key"
          class="kp-seg__item"
          :class="{ 'kp-seg__item--on': filters.time === t.key }"
          @click="filters.time = t.key"
        >
          {{ t.label }}
        </div>
      </div>

      <!-- Custom range pickers -->
      <template v-if="filters.time === 'custom'">
        <q-input
          v-model="filters.from"
          dense
          outlined
          type="date"
          class="kp-filter kp-date"
          label="From"
        />
        <q-input
          v-model="filters.to"
          dense
          outlined
          type="date"
          class="kp-filter kp-date"
          label="To"
        />
      </template>

      <div class="kp-divider" />

      <q-select
        v-model="filters.zone"
        :options="zoneOpts"
        emit-value
        map-options
        dense
        outlined
        options-dense
        class="kp-filter"
        label="Zone"
      />
      <q-select
        v-model="filters.lock"
        :options="lockOpts"
        emit-value
        map-options
        dense
        outlined
        options-dense
        class="kp-filter kp-filter--lock"
        label="Lock"
      />
      <q-select
        v-model="filters.user"
        :options="userOpts"
        emit-value
        map-options
        dense
        outlined
        options-dense
        class="kp-filter"
        label="User"
      />

      <div class="col" />
      <div class="kp-mono" style="font-size: 11.5px; color: var(--kp-muted)">
        {{ filtered.length }} events
      </div>
      <div
        class="kp-link"
        :class="{ 'kp-link--off': !filtered.length }"
        @click="filtered.length && exportCsv()"
      >
        Export CSV
      </div>
      <div v-if="filtersActive" class="kp-link" @click="clear">Clear</div>
      <div
        v-if="isDev"
        class="kp-link kp-link--danger"
        :class="{ 'kp-link--off': !data.logs.length }"
        @click="data.logs.length && clearLogs()"
      >
        Clear Logs
      </div>
    </div>

    <!-- Table -->
    <div class="kp-card overflow-hidden">
      <div class="kp-tablescroll">
      <div class="kp-logtbl kp-logtbl--head">
        <div>Time</div>
        <div>User</div>
        <div>Event</div>
        <div>Lock · Zone</div>
        <div>Method</div>
        <div class="text-right">Result</div>
      </div>
      <div v-for="g in filtered" :key="g.id" class="kp-logtbl">
        <div class="kp-mono" style="font-size: 11px; color: var(--kp-muted)">{{ g.when }}</div>
        <div style="font-size: 12px">{{ g.user }}</div>
        <div style="font-size: 12px; color: var(--kp-ink-2)">{{ g.action }}</div>
        <div>
          <div style="font-size: 11.5px">{{ g.lock }}</div>
          <div style="font-size: 10px; color: var(--kp-faint)">{{ g.zone }}</div>
        </div>
        <div>
          <span
            class="kp-pill"
            :style="{ background: methodBadge(g.method).bg, color: methodBadge(g.method).color }"
            >{{ g.method }}</span
          >
        </div>
        <div class="text-right">
          <span
            class="row inline items-center no-wrap"
            :style="{ color: resultColor(g.result), fontSize: '11px', gap: '5px' }"
          >
            <span
              class="kp-dot"
              :style="{ background: resultColor(g.result), width: '6px', height: '6px' }"
            />{{ g.result }}
          </span>
        </div>
      </div>
      <div v-if="!filtered.length" class="kp-logs-empty">No events match these filters.</div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { methodBadge, resultColor } from '@/utils/format';
import { clearLogs as clearLogsService } from '@/services/logs';

const data = useDataStore();
const $q = useQuasar();

// Clearing all logs is a destructive dev convenience — gate it behind the dev build.
const isDev = import.meta.env.DEV;

async function clearLogs() {
  if (!confirm(`Delete all ${data.logs.length} log entries? This cannot be undone.`)) return;
  try {
    const n = await clearLogsService();
    $q.notify({ type: 'positive', message: `Cleared ${n} log ${n === 1 ? 'entry' : 'entries'}` });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not clear logs',
      caption: e instanceof Error ? e.message : String(e),
    });
  }
}

type TimeRange = 'all' | '1h' | '24h' | '7d' | 'custom';
const filters = reactive<{
  time: TimeRange;
  zone: string;
  lock: string;
  user: string;
  from: string;
  to: string;
}>({
  time: 'all',
  zone: 'all',
  lock: 'all',
  user: 'all',
  from: '',
  to: '',
});

const timeRanges = [
  { key: '1h' as const, label: '1h' },
  { key: '24h' as const, label: '24h' },
  { key: '7d' as const, label: '7d' },
  { key: 'all' as const, label: 'All' },
  { key: 'custom' as const, label: 'Custom' },
];

// Logs are stored as hours-ago; anchor them to a real timestamp so a custom date range can filter them.
const nowMs = Date.now();
const entryMs = (ago: number) => nowMs - ago * 3_600_000;

const uniq = (vals: string[]) => [...new Set(vals)].filter((v) => v !== '—');
const zoneOpts = computed(() => [
  { value: 'all', label: 'All zones' },
  ...uniq(data.logs.map((g) => g.zone)).map((z) => ({ value: z, label: z })),
]);
const lockOpts = computed(() => [
  { value: 'all', label: 'All locks' },
  ...uniq(data.logs.map((g) => g.lock)).map((l) => ({ value: l, label: l })),
]);
const userOpts = computed(() => [
  { value: 'all', label: 'All users' },
  ...[...new Set(data.logs.map((g) => g.user))].map((u) => ({ value: u, label: u })),
]);

function inTimeRange(g: { ago: number }): boolean {
  if (filters.time === 'custom') {
    const ts = entryMs(g.ago);
    const fromMs = filters.from ? new Date(`${filters.from}T00:00:00`).getTime() : -Infinity;
    const toMs = filters.to ? new Date(`${filters.to}T23:59:59.999`).getTime() : Infinity;
    return ts >= fromMs && ts <= toMs;
  }
  const thr = { '1h': 1, '24h': 24, '7d': 168, all: Infinity }[filters.time];
  return g.ago <= thr;
}

const filtered = computed(() =>
  data.logs.filter(
    (g) =>
      inTimeRange(g) &&
      (filters.zone === 'all' || g.zone === filters.zone) &&
      (filters.lock === 'all' || g.lock === filters.lock) &&
      (filters.user === 'all' || g.user === filters.user),
  ),
);

const filtersActive = computed(
  () =>
    filters.time !== 'all' ||
    filters.zone !== 'all' ||
    filters.lock !== 'all' ||
    filters.user !== 'all',
);
function clear() {
  filters.time = 'all';
  filters.zone = 'all';
  filters.lock = 'all';
  filters.user = 'all';
  filters.from = '';
  filters.to = '';
}

const CSV_COLS: { header: string; pick: (g: (typeof data.logs)[number]) => string | number }[] = [
  { header: 'Time', pick: (g) => g.when },
  { header: 'User', pick: (g) => g.user },
  { header: 'Event', pick: (g) => g.action },
  { header: 'Lock', pick: (g) => g.lock },
  { header: 'Zone', pick: (g) => g.zone },
  { header: 'Method', pick: (g) => g.method },
  { header: 'Result', pick: (g) => g.result },
];

const csvCell = (v: string | number) => {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function exportCsv() {
  const rows = [
    CSV_COLS.map((c) => c.header),
    ...filtered.value.map((g) => CSV_COLS.map((c) => csvCell(c.pick(g)))),
  ];
  const csv = rows.map((r) => r.join(',')).join('\r\n');
  const BOM = '\uFEFF'; // helps Excel detect UTF-8
  const blob = new Blob([BOM + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `keyper-logs-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}
</script>

<style scoped lang="scss">
.kp-filterbar {
  gap: 14px;
  padding: 11px 16px;
  flex-wrap: wrap;
}
.kp-seg {
  gap: 3px;
  background: var(--kp-line-3);
  border-radius: 8px;
  padding: 3px;
}
.kp-seg__item {
  padding: 6px 13px;
  border-radius: 6px;
  font-size: 11.5px;
  cursor: pointer;
  color: var(--kp-muted);
}
.kp-seg__item--on {
  background: #fff;
  color: var(--kp-ink);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.kp-divider {
  width: 1px;
  height: 24px;
  background: var(--kp-line);
}
.kp-filter {
  min-width: 130px;
}
.kp-filter--lock {
  min-width: 160px;
}
.kp-filter :deep(.q-field__control) {
  background: #fff;
}
.kp-date {
  min-width: 150px;
}
.kp-link--off {
  opacity: 0.4;
  pointer-events: none;
}
.kp-link--danger {
  color: var(--kp-red);
}
.kp-logtbl {
  display: grid;
  grid-template-columns: 1.1fr 1.4fr 1.7fr 1.4fr 0.8fr 0.9fr;
  padding: 11px 18px;
  align-items: center;
  border-bottom: 1px solid var(--kp-line-3);
}
.kp-logtbl--head {
  background: var(--kp-surface-2);
  border-bottom: 1px solid var(--kp-line);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--kp-muted);
  text-transform: uppercase;
}
.kp-logs-empty {
  padding: 34px;
  text-align: center;
  color: var(--kp-faint);
  font-size: 12.5px;
}
@media (max-width: 720px) {
  .kp-tablescroll {
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
  }
  .kp-logtbl {
    min-width: 720px;
  }
}
@media (max-width: 640px) {
  .kp-filterbar {
    flex-wrap: wrap;
  }
  .kp-filter,
  .kp-filter--lock,
  .kp-date {
    width: 100%;
    min-width: 0;
  }
}
</style>
