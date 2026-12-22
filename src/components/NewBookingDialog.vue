<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">New booking</div>
          <div class="kp-modal__sub">Create a booking, then add its users</div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <!-- Identity -->
        <div class="row q-col-gutter-sm q-mb-md">
          <div class="col">
            <label class="kp-flabel">Booking name</label>
            <input v-model="name" class="kp-input" placeholder="e.g. Apex Tech Conference" />
          </div>
          <div class="col">
            <label class="kp-flabel">Organisation</label>
            <input v-model="org" class="kp-input" placeholder="e.g. Apex Events Ltd" />
          </div>
        </div>
        <div class="q-mb-md">
          <label class="kp-flabel">Host</label>
          <input v-model="host" class="kp-input" placeholder="e.g. Sara Whitlock" />
        </div>

        <!-- Window -->
        <div class="kp-modal__section">Access window <span class="kp-optional">optional</span></div>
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

        <!-- Zones -->
        <div class="row items-center justify-between q-mb-sm">
          <div class="kp-modal__section q-mb-none">Zone access</div>
          <div class="kp-modal__count">{{ selectedZones.length }} of {{ data.zones.length }}</div>
        </div>
        <div class="column q-gutter-xs q-mb-md">
          <div
            v-for="z in data.zones"
            :key="z.id"
            class="kp-zonerow row items-center no-wrap"
            :class="{ 'kp-zonerow--on': selectedZones.includes(z.name) }"
            @click="toggleZone(z.name)"
          >
            <span
              class="kp-zonerow__box"
              :class="{ 'kp-zonerow__box--on': selectedZones.includes(z.name) }"
            >
              <q-icon v-if="selectedZones.includes(z.name)" name="check" size="13px" />
            </span>
            <div class="col">
              <div class="kp-zonerow__name">{{ z.name }}</div>
              <div class="kp-zonerow__sub">
                {{ z.lockIds.length }} lock{{ z.lockIds.length === 1 ? '' : 's' }}
              </div>
            </div>
            <span class="kp-zonerow__type">{{ z.type }}</span>
          </div>
        </div>

        <div v-if="error" class="kp-modal__error">{{ error }}</div>

        <div class="row justify-end q-gutter-sm q-mt-md">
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
            label="Create booking"
            :loading="saving"
            :disable="!canSubmit"
            @click="submit"
          />
        </div>
      </div>
    </div>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuasar } from 'quasar';
import { useRouter } from 'vue-router';
import { useDataStore } from '@/stores/data';
import { createBooking } from '@/services/bookings';

const open = defineModel<boolean>({ default: false });

const $q = useQuasar();
const router = useRouter();
const data = useDataStore();

const name = ref('');
const org = ref('');
const host = ref('');
const startDate = ref('');
const startTime = ref('');
const endDate = ref('');
const endTime = ref('');
const selectedZones = ref<string[]>([]);
const saving = ref(false);

const start = computed(() =>
  startDate.value && startTime.value ? `${startDate.value}T${startTime.value}` : '',
);
const end = computed(() =>
  endDate.value && endTime.value ? `${endDate.value}T${endTime.value}` : '',
);

const error = computed(() => {
  if (start.value && end.value && new Date(end.value) <= new Date(start.value)) {
    return 'End must be after the start.';
  }
  return '';
});
const canSubmit = computed(() => !saving.value && !!name.value.trim() && !error.value);

function toggleZone(zoneName: string) {
  const s = new Set(selectedZones.value);
  if (s.has(zoneName)) s.delete(zoneName);
  else s.add(zoneName);
  selectedZones.value = [...s];
}

// Reset the form each time the dialog opens.
watch(open, (v) => {
  if (!v) return;
  name.value = '';
  org.value = '';
  host.value = '';
  startDate.value = '';
  startTime.value = '';
  endDate.value = '';
  endTime.value = '';
  selectedZones.value = [];
});

async function submit() {
  if (!canSubmit.value) return;
  saving.value = true;
  try {
    const booking = await createBooking({
      name: name.value,
      org: org.value,
      host: host.value,
      ...(start.value ? { start: start.value } : {}),
      ...(end.value ? { end: end.value } : {}),
      zones: selectedZones.value,
    });
    $q.notify({ type: 'positive', message: 'Booking created', caption: 'Add users to provision' });
    open.value = false;
    void router.push({ name: 'booking', params: { id: booking.id } });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not create booking',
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
.kp-zonerow {
  gap: 11px;
  padding: 10px 13px;
  background: var(--kp-surface-2);
  border: 1px solid var(--kp-line-2);
  border-radius: 9px;
  cursor: pointer;
}
.kp-zonerow--on {
  background: #f3faf8;
  border-color: var(--kp-accent-border);
}
.kp-zonerow__box {
  width: 18px;
  height: 18px;
  flex: none;
  border-radius: 5px;
  border: 1.5px solid var(--kp-track);
  background: #fff;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
}
.kp-zonerow__box--on {
  background: var(--kp-accent);
  border-color: var(--kp-accent);
}
.kp-zonerow__name {
  font-size: 12.5px;
  font-weight: 500;
}
.kp-zonerow__sub {
  font-size: 10.5px;
  color: var(--kp-faint);
}
.kp-zonerow__type {
  font-size: 10.5px;
  color: #8a7f6b;
  background: var(--kp-tan-soft);
  padding: 2px 8px;
  border-radius: 20px;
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
