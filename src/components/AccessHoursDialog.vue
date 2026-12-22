<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">{{ editing ? 'Edit access hours' : 'New access hours' }}</div>
          <div class="kp-modal__sub">
            {{
              editing
                ? 'Changes re-sync every code and card that follows this schedule'
                : 'A named schedule — "Business Hours", "Weekends" — shared by any number of codes and cards'
            }}
          </div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <div class="q-mb-md">
          <label class="kp-flabel">Name</label>
          <input v-model="name" class="kp-input" placeholder="e.g. Business Hours" />
        </div>

        <div class="kp-modal__section">
          Weekly hours
          <span class="kp-optional">optional — no days selected is all day, every day</span>
        </div>
        <div class="row q-gutter-xs q-mb-sm">
          <span
            v-for="(label, i) in DAY_LABELS"
            :key="label"
            class="kp-daychip"
            :class="{ 'kp-daychip--on': days.includes(i + 1) }"
            @click="toggleDay(i + 1)"
          >
            {{ label }}
          </span>
        </div>
        <div v-if="days.length" class="row q-col-gutter-sm q-mb-md">
          <div class="col">
            <label class="kp-flabel">From</label>
            <input v-model="dayStart" type="time" class="kp-input" />
          </div>
          <div class="col">
            <label class="kp-flabel">Until</label>
            <input v-model="dayEnd" type="time" class="kp-input" />
          </div>
        </div>
        <div v-if="days.length" class="kp-batch-hint q-mb-md">
          Weekly hours are enforced by the lock itself (TTLock cyclic) — cards only. Pin codes
          can't carry a weekly schedule, so this schedule won't be selectable for codes.
        </div>

        <div class="kp-modal__section">
          Active period <span class="kp-optional">optional — blank is open-ended</span>
        </div>
        <div class="row q-col-gutter-sm q-mb-md">
          <div class="col">
            <label class="kp-flabel">Active from</label>
            <input v-model="startDate" type="date" class="kp-input" />
          </div>
          <div class="col">
            <label class="kp-flabel">Time</label>
            <input v-model="startTime" type="time" class="kp-input" />
          </div>
        </div>
        <div class="row q-col-gutter-sm q-mb-md">
          <div class="col">
            <label class="kp-flabel">Active until</label>
            <input v-model="endDate" type="date" class="kp-input" />
          </div>
          <div class="col">
            <label class="kp-flabel">Time</label>
            <input v-model="endTime" type="time" class="kp-input" />
          </div>
        </div>

        <div v-if="error" class="kp-modal__error q-mb-md">{{ error }}</div>

        <div class="row justify-end q-gutter-sm">
          <q-btn
            unelevated
            no-caps
            class="kp-btn-ghost"
            label="Cancel"
            :disable="saving"
            @click="open = false"
          />
          <q-btn
            unelevated
            no-caps
            color="primary"
            class="kp-btn"
            :label="editing ? 'Save changes' : 'Create schedule'"
            :loading="saving"
            :disable="!name.trim() || !!error"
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
import {
  DAY_LABELS,
  createAccessHours,
  updateAccessHours,
  validateAccessHours,
  type AccessHoursInput,
} from '@/services/access-hours';
import type { AccessHours } from '@/data/access-control';

const open = defineModel<boolean>({ default: false });
const props = defineProps<{ editing?: AccessHours | null }>();
const emit = defineEmits<{ created: [hours: AccessHours] }>();

const $q = useQuasar();

const name = ref('');
const days = ref<number[]>([]);
const dayStart = ref('09:00');
const dayEnd = ref('17:00');
const startDate = ref('');
const startTime = ref('');
const endDate = ref('');
const endTime = ref('');
const saving = ref(false);

// Prefill from the schedule being edited, or reset for a fresh create.
watch(open, (v) => {
  if (!v) return;
  const e = props.editing;
  name.value = e?.name ?? '';
  days.value = e?.days ? [...e.days] : [];
  dayStart.value = e?.dayStart ?? '09:00';
  dayEnd.value = e?.dayEnd ?? '17:00';
  [startDate.value = '', startTime.value = ''] = (e?.start ?? '').split('T');
  [endDate.value = '', endTime.value = ''] = (e?.end ?? '').split('T');
});

function toggleDay(d: number) {
  days.value = days.value.includes(d)
    ? days.value.filter((x) => x !== d)
    : [...days.value, d].sort((a, b) => a - b);
}

const input = computed<AccessHoursInput>(() => ({
  name: name.value,
  days: days.value,
  dayStart: dayStart.value || null,
  dayEnd: dayEnd.value || null,
  start: startDate.value ? `${startDate.value}T${startTime.value || '00:00'}` : null,
  end: endDate.value ? `${endDate.value}T${endTime.value || '00:00'}` : null,
}));

const error = computed(() => (name.value.trim() ? validateAccessHours(input.value) : null));

async function save() {
  if (error.value || !name.value.trim()) return;
  saving.value = true;
  try {
    if (props.editing) {
      await updateAccessHours(props.editing, input.value);
      $q.notify({
        type: 'positive',
        message: 'Schedule updated',
        caption: 'Credentials using it are re-syncing',
      });
    } else {
      const created = await createAccessHours(input.value);
      $q.notify({ type: 'positive', message: 'Schedule created' });
      emit('created', created);
    }
    open.value = false;
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: props.editing ? 'Could not update schedule' : 'Could not create schedule',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    saving.value = false;
  }
}
</script>

<style scoped lang="scss">
.kp-modal {
  width: 560px;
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
  position: sticky;
  top: 0;
  background: #fff;
  border-radius: 14px 14px 0 0;
  z-index: 1;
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
.kp-optional {
  text-transform: none;
  letter-spacing: 0;
  font-weight: 400;
  color: var(--kp-faint);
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
.kp-batch-hint {
  font-size: 11.5px;
  color: var(--kp-muted);
  background: var(--kp-surface-2);
  border: 1px solid var(--kp-line-2);
  border-radius: 9px;
  padding: 9px 12px;
}
.kp-daychip {
  font-size: 11.5px;
  padding: 5px 11px;
  border-radius: 20px;
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  cursor: pointer;
  user-select: none;
}
.kp-daychip--on {
  background: var(--kp-accent);
  border-color: var(--kp-accent);
  color: #fff;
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
.kp-btn {
  font-size: 12.5px;
}
</style>
