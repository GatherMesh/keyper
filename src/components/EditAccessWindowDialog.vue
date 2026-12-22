<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">Edit access window</div>
          <div class="kp-modal__sub">{{ booking?.name }}</div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <div class="kp-modal__section">Starts</div>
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

        <div class="kp-modal__section">Ends</div>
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

        <div v-if="error" class="kp-modal__error">{{ error }}</div>
        <div v-else-if="preview" class="kp-modal__note">
          Access granted <span class="text-weight-medium">{{ preview }}</span
          >.
        </div>

        <div class="row justify-end q-gutter-sm q-mt-md">
          <q-btn
            flat
            no-caps
            class="kp-btn-ghost"
            label="Cancel"
            :disable="busy"
            @click="open = false"
          />
          <q-btn
            unelevated
            no-caps
            color="primary"
            :loading="busy"
            :disable="!!error || !complete"
            label="Save window"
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
import { updateBookingAccessWindow } from '@/services/bookings';
import { formatDateRange } from '@/utils/format';

const props = defineProps<{ bookingId: string }>();
const open = defineModel<boolean>({ default: false });

const $q = useQuasar();
const data = useDataStore();

const startDate = ref('');
const startTime = ref('');
const endDate = ref('');
const endTime = ref('');
const busy = ref(false);

const booking = computed(() => data.bookingById(props.bookingId));

const start = computed(() =>
  startDate.value && startTime.value ? `${startDate.value}T${startTime.value}` : '',
);
const end = computed(() =>
  endDate.value && endTime.value ? `${endDate.value}T${endTime.value}` : '',
);
const complete = computed(() => !!start.value && !!end.value);

const error = computed(() => {
  if (!complete.value) return '';
  return new Date(end.value) <= new Date(start.value) ? 'End must be after the start.' : '';
});

const preview = computed(() =>
  complete.value && !error.value ? formatDateRange(start.value, end.value) : '',
);

// Prefill from the booking's stored window each time the dialog opens.
// `immediate` covers the first open, since the dialog mounts (v-if) with
// `open` already true and a plain watcher would miss that initial state.
watch(
  open,
  (v) => {
    if (!v) return;
    const [sd = '', st = ''] = (booking.value?.start ?? '').split('T');
    const [ed = '', et = ''] = (booking.value?.end ?? '').split('T');
    startDate.value = sd;
    startTime.value = st;
    endDate.value = ed;
    endTime.value = et;
  },
  { immediate: true },
);

async function save() {
  if (!complete.value || error.value || busy.value) return;
  busy.value = true;
  try {
    await updateBookingAccessWindow(props.bookingId, start.value, end.value);
    $q.notify({
      type: 'positive',
      message: `Access window updated for ${booking.value?.name ?? 'booking'}`,
    });
    open.value = false;
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not update access window',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped lang="scss">
.kp-modal {
  width: 480px;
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
.kp-modal__note {
  background: var(--kp-accent-soft);
  border: 1px solid var(--kp-accent-border);
  border-radius: 9px;
  padding: 11px 14px;
  font-size: 12px;
  color: var(--kp-accent-deep);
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
</style>
