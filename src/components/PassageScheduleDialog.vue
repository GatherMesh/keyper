<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">
            {{ editing ? 'Edit passage window' : 'New passage window' }}
          </div>
          <div class="kp-modal__sub">
            A time range where the lock stays open — no code needed. Add more than one
            window to a lock for split hours.
          </div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <div class="q-mb-md">
          <label class="kp-flabel">Name</label>
          <input v-model="name" class="kp-input" placeholder="e.g. Morning open" />
        </div>

        <div class="kp-modal__section">Open between</div>
        <div class="row q-col-gutter-sm q-mb-md">
          <div class="col">
            <label class="kp-flabel">From</label>
            <input v-model="start" type="time" class="kp-input" />
          </div>
          <div class="col">
            <label class="kp-flabel">Until</label>
            <input v-model="end" type="time" class="kp-input" />
          </div>
        </div>

        <div class="kp-modal__section">
          Days <span class="kp-optional">none selected is every day</span>
        </div>
        <div class="row q-gutter-xs q-mb-md">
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

        <!-- Locks -->
        <LockPicker v-model="selectedLocks" :locks="adoptableLocks" />

        <div class="kp-batch-hint q-mb-md">
          The lock enforces this on its own clock — it keeps working with the gateway
          offline. Outside every window the lock goes back to normal (auto-lock applies).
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
            :label="editing ? 'Save changes' : 'Create window'"
            :loading="saving"
            :disable="!!error"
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
import LockPicker from '@/components/LockPicker.vue';
import { useAuthStore } from '@/stores/auth';
import {
  DAY_LABELS,
  createPassageSchedule,
  updatePassageSchedule,
  validatePassage,
  type PassageScheduleInput,
} from '@/services/passage';
import { LOCK_FEATURE, lockSupports, type PassageSchedule } from '@/data/access-control';

const open = defineModel<boolean>({ default: false });
const props = defineProps<{ editing?: PassageSchedule | null }>();

const $q = useQuasar();
const data = useDataStore();
const auth = useAuthStore();

const name = ref('');
const days = ref<number[]>([]);
const start = ref('06:00');
const end = ref('18:00');
const selectedLocks = ref<string[]>([]);
const saving = ref(false);

// Only adopted locks hold the admin creds a setting op needs, and only locks that
// advertise passage mode can hold a window (unknown feature value → offered).
const adoptableLocks = computed(() =>
  data.locks.filter(
    (l) => l.adopted !== false && !l.static && lockSupports(l, LOCK_FEATURE.PASSAGE_MODE, true),
  ),
);

// Prefill from the schedule being edited, or reset for a fresh create.
watch(open, (v) => {
  if (!v) return;
  const e = props.editing;
  name.value = e?.name ?? '';
  days.value = e?.days ? [...e.days] : [];
  start.value = e?.start ?? '06:00';
  end.value = e?.end ?? '18:00';
  const eligible = new Set(adoptableLocks.value.map((l) => l.id));
  selectedLocks.value = e ? e.lockIds.filter((id) => eligible.has(id)) : [];
});

function toggleDay(d: number) {
  days.value = days.value.includes(d)
    ? days.value.filter((x) => x !== d)
    : [...days.value, d].sort((a, b) => a - b);
}

const input = computed<PassageScheduleInput>(() => ({
  name: name.value,
  days: days.value,
  start: start.value,
  end: end.value,
  lockIds: selectedLocks.value,
}));

const error = computed(() => (name.value.trim() ? validatePassage(input.value) : null));

async function save() {
  if (error.value || !name.value.trim()) return;
  const by = auth.email || auth.displayName || 'admin';
  saving.value = true;
  try {
    if (props.editing) {
      await updatePassageSchedule(props.editing, input.value, by);
      $q.notify({ type: 'positive', message: 'Window updated', caption: 'Locks are re-syncing' });
    } else {
      await createPassageSchedule(input.value, by);
      $q.notify({ type: 'positive', message: 'Window created', caption: 'Locks are syncing it now' });
    }
    open.value = false;
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: props.editing ? 'Could not update window' : 'Could not create window',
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
.kp-modal__count {
  font-size: 11px;
  color: var(--kp-faint);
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
