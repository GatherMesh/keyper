<template>
  <q-dialog
    v-model="open"
    :persistent="saving || readingCsv"
    transition-show="jump-up"
    transition-hide="jump-down"
  >
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">{{ editing ? 'Edit card' : 'Add cards' }}</div>
          <div class="kp-modal__sub">
            {{
              editing
                ? 'Changes re-issue the card on its locks'
                : 'Grant RFID cards on the locks you pick — no booking needed'
            }}
          </div>
        </div>
        <q-btn
          flat
          dense
          round
          icon="close"
          aria-label="Close"
          :disable="saving || readingCsv"
          @click="open = false"
        />
      </div>

      <fieldset
        class="q-pa-lg"
        style="border: 0; margin: 0; min-width: 0"
        :disabled="saving || readingCsv"
      >
        <!-- Single card vs bulk paste (create only) -->
        <q-btn-toggle
          v-if="!editing"
          v-model="mode"
          :disable="saving || readingCsv"
          unelevated
          no-caps
          dense
          spread
          toggle-color="primary"
          color="white"
          text-color="dark"
          class="kp-mode-toggle q-mb-md"
          :options="[
            { label: 'Single card', value: 'single' },
            { label: 'Bulk add', value: 'bulk' },
            { label: 'Import CSV', value: 'csv' },
          ]"
        />

        <!-- Single card -->
        <template v-if="mode === 'single'">
          <div class="row q-col-gutter-sm q-mb-md">
            <div class="col">
              <label class="kp-flabel">Name</label>
              <input v-model="name" class="kp-input" placeholder="e.g. Cleaner card 1" />
            </div>
            <div class="col-auto" style="width: 190px">
              <label class="kp-flabel">Card UID (hex or decimal)</label>
              <input v-model="uidRaw" class="kp-input kp-mono" placeholder="04:A3:9F:2C" />
            </div>
          </div>
        </template>

        <!-- Bulk paste -->
        <template v-else-if="mode === 'bulk'">
          <label class="kp-flabel">One card per line — UID, then an optional name</label>
          <textarea
            v-model="bulkText"
            class="kp-input kp-mono kp-bulk"
            rows="6"
            :placeholder="'04:A3:9F:2C  Cleaner 1\n04:B1:22:7E  Cleaner 2\n2882382632   Spare'"
          />
          <div class="kp-batch-hint q-mb-md">{{ bulkHint }}</div>
        </template>

        <template v-else>
          <label for="card-csv" class="kp-flabel">CSV file</label>
          <input
            id="card-csv"
            type="file"
            accept=".csv,text/csv"
            class="kp-input q-mb-sm"
            @change="readCsv"
          />
          <div class="kp-batch-hint q-mb-md">
            Headers: Card Name, Card UID, Locks (Semi-Colon Separated). Use exact lock names,
            separated by semicolons. UIDs can be hex or decimal. Rows with a blank name, UID, or
            locks field are ignored. Re-importing the same file and access window resumes cards
            already saved.
            <div v-if="csvText && !csv.error">{{ csv.cards.length }} cards ready to import.</div>
          </div>
        </template>

        <div class="q-mb-md">
          <label for="card-tag" class="kp-flabel">
            {{ mode === 'single' ? 'Tag (optional)' : 'Batch tag' }}
          </label>
          <input id="card-tag" v-model="tag" class="kp-input" aria-describedby="card-tag-hint" />
          <div id="card-tag-hint" class="kp-batch-hint">
            Filter by this tag on the Cards page to revoke the group together.
            <template v-if="mode === 'csv'">Resumed imports keep their original tags.</template>
          </div>
        </div>

        <!-- Access hours -->
        <div class="kp-modal__section">
          Access hours
          <span class="kp-optional">{{
            mode === 'single' ? 'when the card works' : 'applies to the whole batch'
          }}</span>
        </div>
        <div class="row items-center no-wrap q-mb-md" style="gap: 10px">
          <select v-model="schedule" class="kp-input col">
            <option value="">Permanent — works until removed</option>
            <option v-for="h in data.accessHours" :key="h.id" :value="h.id">
              {{ h.name }} — {{ describeAccessHours(h) }}
            </option>
            <option value="custom">Custom window…</option>
          </select>
          <q-btn
            flat
            dense
            no-caps
            class="kp-link"
            label="New schedule"
            :disable="saving || readingCsv"
            @click="hoursOpen = true"
          />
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

        <!-- Locks -->
        <LockPicker
          v-if="mode !== 'csv'"
          v-model="selectedLocks"
          v-model:zones="selectedZones"
          :locks="adoptableLocks"
        />

        <div v-if="importProgress" class="kp-batch-hint q-mb-md" role="status">
          {{ importProgress }}
        </div>
        <div v-if="error" class="kp-modal__error q-mb-md" role="alert">{{ error }}</div>

        <div class="row justify-end q-gutter-sm">
          <q-btn
            unelevated
            no-caps
            class="kp-btn-ghost"
            label="Cancel"
            :disable="saving || readingCsv"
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
      </fieldset>
    </div>
  </q-dialog>
  <AccessHoursDialog v-model="hoursOpen" @created="(h) => (schedule = h.id)" />
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import LockPicker from '@/components/LockPicker.vue';
import AccessHoursDialog from '@/components/AccessHoursDialog.vue';
import { describeAccessHours } from '@/services/access-hours';
import {
  createAccessCard,
  importAccessCards,
  parseBulkCards,
  parseCardUid,
  parseCardCsv,
  uidToHex,
  updateAccessCard,
} from '@/services/access-cards';
import type { AccessCard } from '@/data/access-control';

const open = defineModel<boolean>({ default: false });
const props = defineProps<{ editing?: AccessCard | null }>();

const $q = useQuasar();
const data = useDataStore();

const mode = ref<'single' | 'bulk' | 'csv'>('single');
const name = ref('');
const tag = ref('');
const defaultTag = ref('');
const uidRaw = ref('');
const bulkText = ref('');
const csvText = ref('');
const csvReadError = ref('');
const csvImportError = ref('');
const importProgress = ref('');
const readingCsv = ref(false);
// '' = permanent, 'custom' = the inline window fields, else an accessHours id.
const schedule = ref('');
const hoursOpen = ref(false);
const startDate = ref('');
const startTime = ref('');
const endDate = ref('');
const endTime = ref('');
const selectedLocks = ref<string[]>([]);
const selectedZones = ref<string[]>([]);
const saving = ref(false);

// Only adopted locks can hold credentials — the reconciler refuses ops for
// discovered-but-unadopted ones (and provisioning skips them regardless).
const adoptableLocks = computed(() => data.locks.filter((l) => l.adopted !== false && !l.static));

// Prefill from the card being edited, or reset for a fresh create.
watch(open, (v) => {
  if (!v) return;
  const e = props.editing;
  mode.value = 'single';
  name.value = e?.name ?? '';
  defaultTag.value = `Import ${new Date().toLocaleString()}`;
  tag.value = e?.tag ?? '';
  uidRaw.value = e ? uidToHex(e.uid) : '';
  bulkText.value = '';
  csvText.value = csvReadError.value = csvImportError.value = importProgress.value = '';
  schedule.value = e?.accessHoursId ?? (e?.start || e?.end ? 'custom' : '');
  [startDate.value = '', startTime.value = ''] = (e?.start ?? '').split('T');
  [endDate.value = '', endTime.value = ''] = (e?.end ?? '').split('T');
  const eligible = new Set(adoptableLocks.value.map((l) => l.id));
  selectedLocks.value = e ? e.lockIds.filter((id) => eligible.has(id)) : [];
  selectedZones.value = e?.zoneIds ? [...e.zoneIds] : [];
});

watch(mode, (value) => {
  if (value !== 'single' && !tag.value.trim()) tag.value = defaultTag.value;
});

const start = computed(() =>
  startDate.value ? `${startDate.value}T${startTime.value || '00:00'}` : '',
);
const end = computed(() => (endDate.value ? `${endDate.value}T${endTime.value || '00:00'}` : ''));

const parsedUid = computed(() => parseCardUid(uidRaw.value));
const bulk = computed(() => parseBulkCards(bulkText.value));
const csv = computed(() => {
  try {
    return { cards: csvText.value ? parseCardCsv(csvText.value, data.locks) : [], error: '' };
  } catch (e) {
    return { cards: [], error: e instanceof Error ? e.message : String(e) };
  }
});

async function readCsv(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0];
  csvText.value = csvReadError.value = csvImportError.value = importProgress.value = '';
  if (!file) return;
  readingCsv.value = true;
  try {
    csvText.value = await file.text();
    if (!csvText.value.trim()) csvReadError.value = 'The CSV is empty.';
  } catch (e) {
    csvReadError.value = `Could not read CSV: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    readingCsv.value = false;
  }
}

const bulkHint = computed(() => {
  const n = bulk.value.cards.length;
  if (!bulkText.value.trim()) return 'Paste UIDs straight from a reader — hex or decimal.';
  return `${n} card${n === 1 ? '' : 's'} parsed.`;
});

const error = computed(() => {
  if (mode.value === 'csv') {
    if (csvImportError.value || csvReadError.value || csv.value.error)
      return csvImportError.value || csvReadError.value || csv.value.error;
  }
  if (mode.value === 'bulk' && bulk.value.badLines.length) {
    return `Line${bulk.value.badLines.length === 1 ? '' : 's'} ${bulk.value.badLines.join(', ')}: not a valid MIFARE UID (4 hex bytes or a decimal number).`;
  }
  if (mode.value === 'single' && uidRaw.value.trim() && parsedUid.value == null) {
    return 'Enter a valid MIFARE UID — 4 hex bytes (e.g. 04:A3:9F:2C) or a decimal number.';
  }
  if (schedule.value === 'custom') {
    if ((startTime.value && !startDate.value) || (endTime.value && !endDate.value))
      return 'Choose a date for each time.';
    if ([start.value, end.value].some((v) => v && !Number.isFinite(new Date(v).getTime())))
      return 'Enter valid start and end dates.';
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
  if (saving.value || readingCsv.value || error.value) return false;
  if (mode.value !== 'single' && !tag.value.trim()) return false;
  if (mode.value === 'csv') return csv.value.cards.length >= 1;
  if (!selectedLocks.value.length) return false;
  if (mode.value === 'bulk') return bulk.value.cards.length >= 1;
  return parsedUid.value != null;
});

const submitLabel = computed(() => {
  if (props.editing) return 'Save changes';
  if (mode.value === 'csv') return `Import ${csv.value.cards.length} cards`;
  if (mode.value === 'bulk' && bulk.value.cards.length > 1)
    return `Add ${bulk.value.cards.length} cards`;
  return 'Add card';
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
      await updateAccessCard(props.editing, {
        tag: tag.value,
        name: name.value,
        uid: parsedUid.value!,
        ...window,
        lockIds: selectedLocks.value,
        zoneIds: selectedZones.value,
      });
      $q.notify({ type: 'positive', message: 'Card updated', caption: 'Locks are re-syncing' });
    } else if (mode.value === 'csv') {
      // Snapshot the validated rows; live card subscriptions change during the import.
      const cards = csv.value.cards;
      await importAccessCards(
        cards.map((card) => ({ ...card, ...window, tag: tag.value })),
        (message) => {
          importProgress.value = message;
        },
      );
      $q.notify({
        type: 'positive',
        message: `${cards.length} cards imported`,
        caption: 'Locks are syncing them now',
      });
    } else if (mode.value === 'bulk') {
      for (const c of bulk.value.cards) {
        await createAccessCard({
          ...c,
          tag: tag.value,
          ...window,
          lockIds: selectedLocks.value,
          zoneIds: selectedZones.value,
        });
      }
      const n = bulk.value.cards.length;
      $q.notify({
        type: 'positive',
        message: `${n} card${n === 1 ? '' : 's'} added`,
        caption: `On ${selectedLocks.value.length} lock${selectedLocks.value.length === 1 ? '' : 's'}`,
      });
    } else {
      await createAccessCard({
        tag: tag.value,
        name: name.value,
        uid: parsedUid.value!,
        ...window,
        lockIds: selectedLocks.value,
        zoneIds: selectedZones.value,
      });
      $q.notify({ type: 'positive', message: 'Card added', caption: 'Locks are syncing it now' });
    }
    open.value = false;
  } catch (e) {
    if (mode.value === 'csv') {
      csvImportError.value = `Import stopped. ${e instanceof Error ? e.message : String(e)} Close and reopen this dialog to retry the same CSV and access window; matching saved cards will be resumed.`;
    }
    $q.notify({
      type: 'negative',
      message: props.editing ? 'Could not update card' : 'Could not add cards',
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
.kp-bulk {
  resize: vertical;
  margin-bottom: 8px;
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
