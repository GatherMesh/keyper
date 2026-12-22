<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">{{ editing ? 'Edit access code' : 'New access codes' }}</div>
          <div class="kp-modal__sub">
            {{
              editing
                ? 'Changes re-issue the code on its locks'
                : 'A standalone pin on the locks you pick — no booking needed'
            }}
          </div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <!-- Single code vs one-per-month batch (create only) -->
        <q-btn-toggle
          v-if="!editing"
          v-model="mode"
          unelevated
          no-caps
          dense
          spread
          toggle-color="primary"
          color="white"
          text-color="dark"
          class="kp-mode-toggle q-mb-md"
          :options="[
            { label: 'Single code', value: 'single' },
            { label: 'One code per month', value: 'monthly' },
          ]"
        />

        <!-- Single code -->
        <template v-if="mode === 'single'">
          <div class="row q-col-gutter-sm q-mb-md">
            <div class="col">
              <label class="kp-flabel">Name</label>
              <input v-model="name" class="kp-input" placeholder="e.g. Cleaning crew — July" />
            </div>
            <div class="col-auto" style="width: 170px">
              <label class="kp-flabel">Code (4–9 digits)</label>
              <div class="row items-center no-wrap" style="gap: 6px">
                <input v-model="codeValue" class="kp-input kp-mono" inputmode="numeric" />
                <q-btn
                  flat
                  dense
                  round
                  icon="casino"
                  size="sm"
                  title="Generate a random code"
                  @click="codeValue = generateCode(BATCH_CODE_LENGTH)"
                />
              </div>
            </div>
          </div>

          <div class="kp-modal__section">
            Access hours <span class="kp-optional">when this code works</span>
          </div>
          <div class="row items-center no-wrap q-mb-md" style="gap: 10px">
            <select v-model="schedule" class="kp-input col">
              <option value="">Permanent — works until removed</option>
              <option
                v-for="h in data.accessHours"
                :key="h.id"
                :value="h.id"
                :disabled="!!h.days?.length"
              >
                {{ h.name }} — {{ describeAccessHours(h)
                }}{{ h.days?.length ? ' (cards only)' : '' }}
              </option>
              <option value="custom">Custom window…</option>
            </select>
            <span class="kp-link" @click="hoursOpen = true">New schedule</span>
          </div>
          <template v-if="schedule === 'custom'">
            <div class="row q-col-gutter-sm q-mb-md">
              <div class="col">
                <label class="kp-flabel">Start date</label>
                <input v-model="startDate" type="date" class="kp-input" />
              </div>
              <div class="col">
                <label class="kp-flabel">Start time</label>
                <input v-model="startTime" type="time" class="kp-input" />
              </div>
            </div>
            <div class="row q-col-gutter-sm q-mb-md">
              <div class="col">
                <label class="kp-flabel">End date</label>
                <input v-model="endDate" type="date" class="kp-input" />
              </div>
              <div class="col">
                <label class="kp-flabel">End time</label>
                <input v-model="endTime" type="time" class="kp-input" />
              </div>
            </div>
          </template>
        </template>

        <!-- Monthly batch -->
        <template v-else>
          <div class="row q-col-gutter-sm q-mb-md">
            <div class="col">
              <label for="monthly-name-prefix" class="kp-flabel">Name prefix (optional)</label>
              <input
                id="monthly-name-prefix"
                v-model="namePrefix"
                class="kp-input"
                placeholder="e.g. CT Cottage"
              />
            </div>
            <div class="col-auto" style="width: 170px">
              <label for="monthly-code-length" class="kp-flabel">Code length</label>
              <select id="monthly-code-length" v-model="codeLength" class="kp-input">
                <option v-for="digits in [4, 5, 6, 7, 8, 9]" :key="digits" :value="digits">
                  {{ digits }} digits
                </option>
              </select>
            </div>
          </div>
          <div class="row q-col-gutter-sm q-mb-sm">
            <div class="col">
              <label class="kp-flabel">First month</label>
              <input v-model="fromMonth" type="month" class="kp-input" />
            </div>
            <div class="col">
              <label class="kp-flabel">Last month</label>
              <input v-model="toMonth" type="month" class="kp-input" />
            </div>
          </div>
          <div class="kp-batch-hint q-mb-md">
            {{ batchHint }}
            <span v-if="namePrefix.trim()"> Names: {{ namePrefix.trim() }} - {{ nameMonth }}.</span>
          </div>
        </template>

        <!-- Locks -->
        <LockPicker v-model="selectedLocks" v-model:zones="selectedZones" :locks="adoptableLocks" />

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
            :label="submitLabel"
            :loading="saving"
            :disable="!canSubmit"
            @click="submit"
          />
        </div>
      </div>
    </div>
  </q-dialog>
  <!-- Weekly schedules can't be picked for codes, so don't auto-select one. -->
  <AccessHoursDialog
    v-model="hoursOpen"
    @created="(h) => (schedule = h.days?.length ? schedule : h.id)"
  />
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import LockPicker from '@/components/LockPicker.vue';
import AccessHoursDialog from '@/components/AccessHoursDialog.vue';
import { describeAccessHours } from '@/services/access-hours';
import { generateCode } from '@/services/provisioning';
import {
  BATCH_CODE_LENGTH,
  BATCH_MAX_MONTHS,
  createAccessCode,
  monthlyCodeInputs,
  updateAccessCode,
  validateCodeValue,
} from '@/services/access-codes';
import type { AccessCode } from '@/data/access-control';

const open = defineModel<boolean>({ default: false });
const props = defineProps<{ editing?: AccessCode | null }>();

const $q = useQuasar();
const data = useDataStore();

const mode = ref<'single' | 'monthly'>('single');
const name = ref('');
const codeValue = ref('');
// '' = permanent, 'custom' = the inline window fields, else an accessHours id.
const schedule = ref('');
const hoursOpen = ref(false);
const startDate = ref('');
const startTime = ref('');
const endDate = ref('');
const endTime = ref('');
const fromMonth = ref('');
const toMonth = ref('');
const namePrefix = ref('');
const codeLength = ref(BATCH_CODE_LENGTH);
const selectedLocks = ref<string[]>([]);
const selectedZones = ref<string[]>([]);
const saving = ref(false);

// Only adopted locks can hold credentials — the reconciler refuses ops for
// discovered-but-unadopted ones (and provisioning skips them regardless).
const adoptableLocks = computed(() => data.locks.filter((l) => l.adopted !== false));

// Prefill from the code being edited, or reset for a fresh create.
watch(open, (v) => {
  if (!v) return;
  const e = props.editing;
  mode.value = 'single';
  name.value = e?.name ?? '';
  codeValue.value = e?.code ?? generateCode(BATCH_CODE_LENGTH);
  schedule.value = e?.accessHoursId ?? (e?.start || e?.end ? 'custom' : '');
  [startDate.value = '', startTime.value = ''] = (e?.start ?? '').split('T');
  [endDate.value = '', endTime.value = ''] = (e?.end ?? '').split('T');
  fromMonth.value = '';
  toMonth.value = '';
  namePrefix.value = '';
  codeLength.value = BATCH_CODE_LENGTH;
  const eligible = new Set(adoptableLocks.value.map((l) => l.id));
  selectedLocks.value = e ? e.lockIds.filter((id) => eligible.has(id)) : [];
  selectedZones.value = e?.zoneIds ? [...e.zoneIds] : [];
});

const start = computed(() =>
  startDate.value ? `${startDate.value}T${startTime.value || '00:00'}` : '',
);
const end = computed(() => (endDate.value ? `${endDate.value}T${endTime.value || '00:00'}` : ''));

/** Whole months in the batch range, or 0 when the range is not yet valid. */
const batchMonths = computed(() => {
  const p = (m: string) => /^(\d{4})-(\d{2})$/.exec(m);
  const f = p(fromMonth.value);
  const t = p(toMonth.value);
  if (!f || !t) return 0;
  return (Number(t[1]) - Number(f[1])) * 12 + (Number(t[2]) - Number(f[2])) + 1;
});

const batchHint = computed(() => {
  const n = batchMonths.value;
  if (n < 1)
    return `Each month gets its own ${codeLength.value}-digit code, named after the month.`;
  return `${n} code${n === 1 ? '' : 's'} will be created — one ${codeLength.value}-digit code per month, valid for exactly that month.`;
});

const nameMonth = computed(() =>
  fromMonth.value
    ? new Date(`${fromMonth.value}-01T00:00`).toLocaleDateString('en-GB', {
        month: 'long',
        year: 'numeric',
      })
    : '<month name>',
);

const error = computed(() => {
  if (mode.value === 'monthly') {
    if (!fromMonth.value || !toMonth.value) return '';
    if (batchMonths.value < 1) return 'The last month is before the first.';
    if (batchMonths.value > BATCH_MAX_MONTHS)
      return `Batches are capped at ${BATCH_MAX_MONTHS} months.`;
    return '';
  }
  if (codeValue.value) {
    const codeErr = validateCodeValue(codeValue.value);
    if (codeErr) return codeErr;
  }
  if (
    schedule.value === 'custom' &&
    start.value &&
    end.value &&
    new Date(end.value) <= new Date(start.value)
  ) {
    return 'End must be after the start.';
  }
  return '';
});

const canSubmit = computed(() => {
  if (saving.value || error.value) return false;
  if (!selectedLocks.value.length) return false;
  if (mode.value === 'monthly') return batchMonths.value >= 1;
  return !!name.value.trim() && !validateCodeValue(codeValue.value);
});

const submitLabel = computed(() => {
  if (props.editing) return 'Save changes';
  if (mode.value === 'monthly' && batchMonths.value > 1) return `Create ${batchMonths.value} codes`;
  return 'Create code';
});

async function submit() {
  if (!canSubmit.value) return;
  saving.value = true;
  try {
    const custom = schedule.value === 'custom';
    const window = {
      start: custom ? start.value || null : null,
      end: custom ? end.value || null : null,
      accessHoursId: custom || !schedule.value ? null : schedule.value,
    };
    if (props.editing) {
      await updateAccessCode(props.editing, {
        name: name.value,
        code: codeValue.value,
        ...window,
        lockIds: selectedLocks.value,
        zoneIds: selectedZones.value,
      });
      $q.notify({ type: 'positive', message: 'Code updated', caption: 'Locks are re-syncing' });
    } else if (mode.value === 'monthly') {
      const inputs = monthlyCodeInputs(
        fromMonth.value,
        toMonth.value,
        selectedLocks.value,
        selectedZones.value,
        codeLength.value,
        namePrefix.value,
      );
      for (const input of inputs) await createAccessCode(input);
      $q.notify({
        type: 'positive',
        message: `${inputs.length} code${inputs.length === 1 ? '' : 's'} created`,
        caption: `On ${selectedLocks.value.length} lock${selectedLocks.value.length === 1 ? '' : 's'}`,
      });
    } else {
      await createAccessCode({
        name: name.value,
        code: codeValue.value,
        ...window,
        lockIds: selectedLocks.value,
        zoneIds: selectedZones.value,
      });
      $q.notify({ type: 'positive', message: 'Code created', caption: 'Locks are syncing it now' });
    }
    open.value = false;
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: props.editing ? 'Could not update code' : 'Could not create codes',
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
.kp-modal__count {
  font-size: 11px;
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
.kp-mode-toggle {
  border: 1px solid var(--kp-line);
  border-radius: 8px;
  overflow: hidden;
  font-size: 11.5px;
}
.kp-batch-hint {
  font-size: 11.5px;
  color: var(--kp-muted);
  background: var(--kp-surface-2);
  border: 1px solid var(--kp-line-2);
  border-radius: 9px;
  padding: 9px 12px;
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
