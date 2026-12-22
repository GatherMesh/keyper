<template>
  <div style="max-width: 860px">
    <div class="kp-card overflow-hidden q-mb-md">
      <div class="kp-section-head">
        <div>Passage mode</div>
        <q-btn
          unelevated
          no-caps
          dense
          class="kp-btn-soft"
          label="+ New window"
          @click="startCreate"
        />
      </div>

      <div v-if="!data.passageSchedules.length" class="kp-hours-empty">
        No passage windows yet. Create e.g. "Morning open" (06:00–11:00) and apply it to any
        locks — add a second window for the afternoon and both run on the same door.
      </div>

      <div
        v-for="s in data.passageSchedules"
        :key="s.id"
        class="kp-hoursrow row items-center no-wrap"
      >
        <div class="col" style="min-width: 0">
          <div class="row items-center no-wrap" style="gap: 8px">
            <span class="kp-hoursrow__name ellipsis">{{ s.name }}</span>
            <span class="kp-hoursrow__type">{{ describePassage(s) }}</span>
          </div>
          <div class="kp-hoursrow__sub ellipsis">{{ lockLabel(s) }}</div>
        </div>

        <q-btn flat dense round icon="edit" size="sm" title="Edit" @click="startEdit(s)" />
        <q-btn
          flat
          dense
          round
          icon="delete_outline"
          size="sm"
          color="negative"
          title="Delete"
          @click="confirmDelete(s)"
        />
      </div>
    </div>

    <div v-if="byLock.length" class="kp-card overflow-hidden q-mb-md">
      <div class="kp-section-head"><div>By lock</div></div>
      <div v-for="row in byLock" :key="row.id" class="kp-hoursrow row items-center no-wrap">
        <div class="col" style="min-width: 0">
          <div class="kp-hoursrow__name ellipsis">{{ row.name }}</div>
          <div class="kp-hoursrow__sub ellipsis">{{ row.windows }}</div>
          <!-- What the LOCK says it holds, once someone has asked it. This is the
               only view that can disagree with the row above — and that
               disagreement is the whole point of the read. -->
          <div v-if="row.actual" class="kp-hoursrow__actual">
            <span :class="row.actualMatches ? 'kp-ok' : 'kp-bad'">
              {{ row.actualMatches ? 'lock agrees' : 'lock reports' }}:
            </span>
            {{ row.actual }}
            <span class="kp-hoursrow__raw kp-mono">{{ row.actualRaw }}</span>
          </div>
        </div>
        <span v-if="row.applied" class="kp-hoursrow__type">on lock</span>
        <span v-else class="kp-hoursrow__type kp-hoursrow__type--wait">syncing</span>
        <q-btn
          flat
          dense
          round
          icon="troubleshoot"
          size="sm"
          title="Ask the lock what it actually holds"
          @click="checkLock(row.id)"
        />
      </div>
    </div>

    <div class="kp-card q-pa-lg">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 6px">How these work</div>
      <div style="font-size: 12px; color: var(--kp-muted); line-height: 1.6">
        A passage window keeps a lock open — no code, no card — for a daily time range. The lock
        stores the windows itself and runs them off its own clock, so they keep working with the
        gateway offline. A lock can hold several windows (06:00–11:00 and 13:00–20:00, say);
        outside all of them the lock behaves normally and auto-lock applies. A window can't cross
        midnight — split it into two.
      </div>
    </div>

    <PassageScheduleDialog v-model="dialogOpen" :editing="editing" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { useAuthStore } from '@/stores/auth';
import { deletePassageSchedule, describePassage } from '@/services/passage';
import { requestPassageRead } from '@/services/locks';
import PassageScheduleDialog from '@/components/PassageScheduleDialog.vue';
import { passageValue, type PassageSchedule } from '@/data/access-control';

const $q = useQuasar();
const data = useDataStore();
const auth = useAuthStore();

const dialogOpen = ref(false);
const editing = ref<PassageSchedule | null>(null);

function startCreate() {
  editing.value = null;
  dialogOpen.value = true;
}
function startEdit(s: PassageSchedule) {
  editing.value = s;
  dialogOpen.value = true;
}

function lockLabel(s: PassageSchedule): string {
  const names = s.lockIds
    .map((id) => data.lockById(id)?.name)
    .filter((n): n is string => !!n);
  if (!names.length) return 'No locks';
  return names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} +${names.length - 3}`;
}

/**
 * Roll the schedules up per lock — the view that actually answers "what is this
 * door doing today". `applied` compares what the lock last confirmed
 * (settings.passageWindows) with what the schedules currently say it should hold.
 */
const byLock = computed(() =>
  data.locks
    .filter((l) => l.adopted !== false && data.passageSchedules.some((s) => s.lockIds.includes(l.id)))
    .map((l) => {
      const mine = data.passageSchedules.filter((s) => s.lockIds.includes(l.id));
      const a = l.passageActual;
      const actualWindows = (a?.windows ?? []).map(
        (w) => `${hhmm(w.start)}–${hhmm(w.end)} (${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][w.days - 1] ?? `day ${w.days}`}, month ${w.month})`,
      );
      // The lock holds one record per weekday, so expand each schedule the way the
      // gateway does (one ADD per day) and compare the two sets by day + times.
      const expected = mine
        .flatMap((s) => (s.days?.length ? s.days : [1, 2, 3, 4, 5, 6, 7]).map((d) => `${d}:${s.start}-${s.end}`))
        .sort()
        .join(';');
      const reported = (a?.windows ?? [])
        .map((w) => `${w.days}:${hhmm(w.start)}-${hhmm(w.end)}`)
        .sort()
        .join(';');
      return {
        id: l.id,
        name: l.name,
        windows: mine.map(describePassage).join(' · '),
        applied: l.settings?.passageWindows === passageValue(mine),
        actual: a ? (actualWindows.join(' · ') || 'no windows') : '',
        actualRaw: a?.raw ?? '',
        actualMatches: !!a && reported === expected,
      };
    }),
);

/** Minutes of day → "06:00". */
function hhmm(mins: number): string {
  const m = ((mins % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function checkLock(lockId: string) {
  requestPassageRead(lockId)
    .then(() =>
      $q.notify({
        type: 'info',
        message: 'Asking the lock…',
        caption: 'The answer appears here once a gateway reaches it.',
      }),
    )
    .catch((e) =>
      $q.notify({
        type: 'negative',
        message: 'Could not queue the read',
        caption: e instanceof Error ? e.message : String(e),
      }),
    );
}

function confirmDelete(s: PassageSchedule) {
  $q.dialog({
    title: 'Delete passage window',
    message: `Delete "${s.name}"? The locks holding it will be re-synced without it.`,
    cancel: true,
  }).onOk(() => {
    deletePassageSchedule(s, auth.email || auth.displayName || 'admin')
      .then(() => $q.notify({ type: 'positive', message: 'Window deleted' }))
      .catch((e) =>
        $q.notify({
          type: 'negative',
          message: 'Could not delete window',
          caption: e instanceof Error ? e.message : String(e),
        }),
      );
  });
}
</script>

<style scoped lang="scss">
.kp-hours-empty {
  padding: 22px 18px;
  font-size: 12.5px;
  color: var(--kp-faint);
  text-align: center;
}
.kp-hoursrow {
  gap: 12px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-hoursrow__name {
  font-size: 13px;
  font-weight: 500;
}
.kp-hoursrow__sub {
  font-size: 11.5px;
  color: var(--kp-muted);
  margin-top: 2px;
}
.kp-hoursrow__type {
  font-size: 10.5px;
  color: #8a7f6b;
  background: var(--kp-tan-soft);
  padding: 2px 8px;
  border-radius: 20px;
  flex: none;
}
.kp-hoursrow__actual {
  font-size: 11px;
  color: var(--kp-muted);
  margin-top: 3px;
}
.kp-hoursrow__raw {
  color: var(--kp-faint);
  font-size: 10px;
  margin-left: 6px;
}
.kp-ok {
  color: var(--kp-accent-deep);
}
.kp-bad {
  color: var(--kp-red);
}
.kp-hoursrow__type--wait {
  color: var(--kp-muted);
  background: var(--kp-line-3);
}
.kp-btn-soft {
  border: 1px solid var(--kp-accent-border);
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
  font-size: 11.5px;
}
@media (max-width: 640px) {
  .kp-hoursrow {
    flex-wrap: wrap;
  }
}
</style>
