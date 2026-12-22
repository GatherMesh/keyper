<template>
  <div style="max-width: 860px">
    <div class="kp-card overflow-hidden q-mb-md">
      <div class="kp-section-head">
        <div>Access hours</div>
        <q-btn
          unelevated
          no-caps
          dense
          class="kp-btn-soft"
          label="+ New schedule"
          @click="startCreate"
        />
      </div>

      <div v-if="!data.accessHours.length" class="kp-hours-empty">
        No schedules yet. Create e.g. "Business Hours" (Mon–Fri 9–5) once, then share it across
        any number of codes and cards — credentials without one are permanent.
      </div>

      <div v-for="h in data.accessHours" :key="h.id" class="kp-hoursrow row items-center no-wrap">
        <div class="col" style="min-width: 0">
          <div class="row items-center no-wrap" style="gap: 8px">
            <span class="kp-hoursrow__name ellipsis">{{ h.name }}</span>
            <span class="kp-hoursrow__type">{{ categoryLabel(h) }}</span>
          </div>
          <div class="kp-hoursrow__sub ellipsis">
            {{ describeAccessHours(h) }}
            <span class="kp-hoursrow__usage">— {{ usageLabel(h) }}</span>
          </div>
        </div>

        <q-btn flat dense round icon="edit" size="sm" title="Edit" @click="startEdit(h)" />
        <q-btn
          flat
          dense
          round
          icon="delete_outline"
          size="sm"
          color="negative"
          title="Delete"
          @click="confirmDelete(h)"
        />
      </div>
    </div>

    <div class="kp-card q-pa-lg">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 6px">How these work</div>
      <div style="font-size: 12px; color: var(--kp-muted); line-height: 1.6">
        An access-hours schedule is shared: any number of codes and cards can follow the same one,
        and editing it re-syncs every credential that does. Schedules map onto what the lock itself
        enforces — permanent, a dated window, or weekly hours (TTLock cyclic). Weekly hours are
        enforced on cards only; pin codes can't carry a weekly schedule on this hardware.
      </div>
    </div>

    <AccessHoursDialog v-model="dialogOpen" :editing="editing" />
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import {
  categoryLabel,
  deleteAccessHours,
  describeAccessHours,
} from '@/services/access-hours';
import AccessHoursDialog from '@/components/AccessHoursDialog.vue';
import type { AccessHours } from '@/data/access-control';

const $q = useQuasar();
const data = useDataStore();

const dialogOpen = ref(false);
const editing = ref<AccessHours | null>(null);

function startCreate() {
  editing.value = null;
  dialogOpen.value = true;
}
function startEdit(h: AccessHours) {
  editing.value = h;
  dialogOpen.value = true;
}

/** "2 codes, 3 cards" from the live store — who shares this schedule. */
function usageLabel(h: AccessHours): string {
  const codes = data.accessCodes.filter((c) => c.accessHoursId === h.id).length;
  const cards = data.accessCards.filter((c) => c.accessHoursId === h.id).length;
  const parts: string[] = [];
  if (codes) parts.push(`${codes} code${codes === 1 ? '' : 's'}`);
  if (cards) parts.push(`${cards} card${cards === 1 ? '' : 's'}`);
  return parts.length ? `used by ${parts.join(', ')}` : 'not in use';
}

function confirmDelete(h: AccessHours) {
  $q.dialog({
    title: 'Delete schedule',
    message: `Delete "${h.name}"? Codes and cards must be moved off it first.`,
    cancel: true,
  }).onOk(() => {
    deleteAccessHours(h)
      .then(() => $q.notify({ type: 'positive', message: 'Schedule deleted' }))
      .catch((e) =>
        $q.notify({
          type: 'negative',
          message: 'Could not delete schedule',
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
.kp-hoursrow__usage {
  color: var(--kp-faint);
}
.kp-hoursrow__type {
  font-size: 10.5px;
  color: #8a7f6b;
  background: var(--kp-tan-soft);
  padding: 2px 8px;
  border-radius: 20px;
  flex: none;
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
