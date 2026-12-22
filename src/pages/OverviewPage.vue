<template>
  <div>
    <!-- Stats -->
    <div class="kp-stats q-mb-md">
      <div v-for="s in stats" :key="s.label" class="kp-card q-pa-md">
        <div class="kp-stat__label row items-center no-wrap">
          <q-icon :name="s.icon" size="15px" />{{ s.label }}
        </div>
        <div class="kp-stat__value kp-mono">{{ s.value }}</div>
        <div class="kp-stat__sub" :style="{ color: s.subColor }">{{ s.sub }}</div>
      </div>
    </div>

    <div class="kp-overview-grid">
      <!-- Lock capacity -->
      <div class="kp-card overflow-hidden">
        <div class="kp-section-head">
          <div>Lock capacity</div>
          <div class="kp-link" @click="router.push({ name: 'locks' })">View all locks →</div>
        </div>
        <div class="q-py-xs">
          <div
            v-for="l in topLocks"
            :key="l.id"
            class="kp-row kp-cap row items-center no-wrap"
            @click="openLock(l.id)"
          >
            <div class="col" style="min-width: 0">
              <div class="text-weight-medium" style="font-size: 12.5px">{{ l.name }}</div>
              <div style="font-size: 11px; color: var(--kp-faint)">{{ l.zone }}</div>
            </div>
            <div
              class="kp-cap__num kp-mono"
              :style="{ color: capacityColor(l.codes, ui.showCapacityWarnings) }"
            >
              {{ l.codes }} <span class="kp-cap__lim">/ 200</span>
            </div>
            <div
              class="kp-cap__num kp-mono"
              :style="{ color: capacityColor(l.cards, ui.showCapacityWarnings) }"
            >
              {{ l.cards }} <span class="kp-cap__lim">/ 200</span>
            </div>
            <span
              class="kp-dot"
              style="width: 8px; height: 8px"
              :style="{ background: statusOf(l.status).dot }"
            />
          </div>
        </div>
      </div>

      <!-- Recent activity -->
      <div class="kp-card overflow-hidden">
        <div class="kp-section-head">
          <div>Recent activity</div>
          <div class="kp-link" @click="router.push({ name: 'logs' })">All logs →</div>
        </div>
        <div class="q-py-xs">
          <div v-for="(a, i) in activity" :key="i" class="kp-act row no-wrap items-start">
            <span class="kp-dot kp-act__dot" :style="{ background: a.dot }" />
            <div class="col" style="min-width: 0">
              <div style="font-size: 12px; line-height: 1.35">{{ a.text }}</div>
              <div class="kp-act__time kp-mono">{{ a.time }}</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import type { LogEntry } from '@/data/access-control';
import { useDataStore } from '@/stores/data';
import { capacityColor, resultColor, statusOf } from '@/utils/format';
import { useUiStore } from '@/stores/ui';

const router = useRouter();
const ui = useUiStore();
const data = useDataStore();

const topLocks = computed(() =>
  [...data.locks].sort((a, b) => b.codes + b.cards - (a.codes + a.cards)).slice(0, 6),
);

// Turn a log row's hours-ago value into a compact relative label.
function agoLabel(ago: number): string {
  const min = Math.round(ago * 60);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hrs = Math.round(ago);
  if (hrs < 24) return `${hrs} h ago`;
  const days = Math.round(ago / 24);
  return `${days} d ago`;
}

// Phrase a log row as a one-line activity sentence.
function activityText(g: LogEntry): string {
  const onLock = g.lock && g.lock !== '—' ? ` — ${g.lock}` : '';
  if (g.user === 'System' || g.user === 'Unknown' || g.method === 'system') {
    return `${g.action}${onLock}`;
  }
  return `${g.user} · ${g.action.toLowerCase()}${onLock} via ${g.method}`;
}

// data.logs is kept sorted most-recent-first by the store; surface the latest few.
const activity = computed(() =>
  data.logs.slice(0, 6).map((g) => ({
    dot: resultColor(g.result),
    text: activityText(g),
    time: agoLabel(g.ago),
  })),
);

const stats = computed(() => {
  const locks = data.locks;
  const totalCodes = locks.reduce((a, l) => a + l.codes, 0);
  const online = locks.filter((l) => l.status === 'online').length;
  return [
    {
      icon: 'event_note',
      label: 'Active bookings',
      value: String(data.bookings.filter((b) => b.status === 'active').length),
      sub: '+3 this week',
      subColor: 'var(--kp-green)',
    },
    {
      icon: 'group',
      label: 'Users with access',
      value: String(data.users.length),
      sub: 'across 4 bookings',
      subColor: 'var(--kp-muted)',
    },
    {
      icon: 'lock',
      label: 'Locks online',
      value: `${online}/${locks.length}`,
      sub: '1 offline · 1 low battery',
      subColor: 'var(--kp-amber)',
    },
    {
      icon: 'pin',
      label: 'Codes provisioned',
      value: String(totalCodes),
      sub: '2 locks near 200 limit',
      subColor: 'var(--kp-amber)',
    },
  ];
});

function openLock(id: string) {
  void router.push({ name: 'lock', params: { id } });
}
</script>

<style scoped lang="scss">
.kp-stats {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 14px;
}
.kp-overview-grid {
  display: grid;
  grid-template-columns: 1.55fr 1fr;
  gap: 14px;
}
.kp-stat__label {
  gap: 7px;
  font-size: 11px;
  color: var(--kp-muted);
  margin-bottom: 9px;
}
.kp-stat__value {
  font-size: 27px;
  font-weight: 600;
  letter-spacing: -0.5px;
  line-height: 1;
}
.kp-stat__sub {
  font-size: 11px;
  margin-top: 7px;
}
.kp-cap {
  gap: 14px;
  padding: 10px 17px;
}
.kp-cap__num {
  font-size: 12px;
  width: 70px;
  text-align: right;
}
.kp-cap__lim {
  color: var(--kp-track);
}
.kp-act {
  gap: 11px;
  padding: 9px 17px;
}
.kp-act__dot {
  margin-top: 5px;
}
.kp-act__time {
  font-size: 10.5px;
  color: var(--kp-faint);
  margin-top: 1px;
}
@media (max-width: 900px) {
  .kp-stats {
    grid-template-columns: repeat(2, 1fr);
  }
  .kp-overview-grid {
    grid-template-columns: 1fr;
  }
}
</style>
