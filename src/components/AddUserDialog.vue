<template>
  <q-dialog v-model="store.open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <!-- Header -->
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">Add user</div>
          <div class="kp-modal__sub">to {{ store.booking?.name }}</div>
        </div>
        <div class="kp-modal__close" @click="store.close()">×</div>
      </div>

      <div class="q-pa-lg">
        <!-- Identity -->
        <div class="row q-col-gutter-sm q-mb-md">
          <div class="col">
            <label class="kp-flabel">Full name</label>
            <input v-model="name" class="kp-input" placeholder="e.g. Jordan Avery" />
          </div>
          <div class="col">
            <label class="kp-flabel">Email</label>
            <input v-model="email" class="kp-input" placeholder="jordan@example.com" />
          </div>
        </div>

        <!-- Credentials -->
        <div class="kp-modal__section">Credentials</div>
        <div class="column q-gutter-xs q-mb-md">
          <div
            v-for="c in credRows"
            :key="c.key"
            class="kp-credrow row items-center no-wrap"
            @click="store.toggleCred(c.key)"
          >
            <q-toggle
              :model-value="store.creds[c.key]"
              color="primary"
              dense
              @update:model-value="store.toggleCred(c.key)"
              @click.stop
            />
            <div class="col">
              <div class="kp-credrow__label">{{ c.label }}</div>
              <div class="kp-credrow__sub">{{ c.sub }}</div>
            </div>
          </div>
        </div>

        <!-- Zone access -->
        <div class="row items-center justify-between q-mb-sm">
          <div class="kp-modal__section q-mb-none">Zone access</div>
          <div class="kp-modal__count">
            {{ store.selectedZones.length }} of {{ data.zones.length }} selected
          </div>
        </div>
        <div class="column q-gutter-xs q-mb-md">
          <div
            v-for="z in data.zones"
            :key="z.id"
            class="kp-zonerow row items-center no-wrap"
            :class="{ 'kp-zonerow--on': isOn(z.id) }"
            @click="store.toggleZone(z.id)"
          >
            <span class="kp-zonerow__box" :class="{ 'kp-zonerow__box--on': isOn(z.id) }">
              <q-icon v-if="isOn(z.id)" name="check" size="13px" />
            </span>
            <div class="col">
              <div class="kp-zonerow__name">{{ z.name }}</div>
              <div class="kp-zonerow__sub">
                {{ z.lockIds.length }} lock{{ z.lockIds.length > 1 ? 's' : '' }}
              </div>
            </div>
            <span class="kp-zonerow__type">{{ z.type }}</span>
          </div>
        </div>

        <div class="kp-modal__note">
          Credentials will be written to
          <span class="kp-mono text-weight-medium">{{ store.affectedLocks }}</span> locks across the
          selected zones.
        </div>

        <div class="row justify-end q-gutter-sm q-mt-md">
          <q-btn
            unelevated
            no-caps
            class="kp-btn-ghost"
            label="Cancel"
            :disable="saving"
            @click="store.close()"
          />
          <q-btn
            unelevated
            no-caps
            color="primary"
            class="kp-btn"
            label="Add user & provision"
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
import { computed, ref } from 'vue';
import { useQuasar } from 'quasar';
import { useAddUserStore } from '@/stores/add-user';
import { useDataStore } from '@/stores/data';
import { spareCards } from '@/data/access-control';
import { createUser } from '@/services/users';

const $q = useQuasar();
const store = useAddUserStore();
const data = useDataStore();
const name = ref('');
const email = ref('');
const saving = ref(false);

const isOn = (id: string) => store.selectedZones.includes(id);

const canSubmit = computed(
  () => !saving.value && !!name.value.trim() && !!email.value.trim() && !!store.booking,
);

async function submit() {
  if (!canSubmit.value || !store.booking) return;
  saving.value = true;
  try {
    await createUser({
      name: name.value,
      email: email.value,
      bookingId: store.booking.id,
      bookingName: store.booking.name,
      zoneIds: store.selectedZones,
      window: store.booking.dates,
      creds: { ...store.creds },
    });
    $q.notify({
      type: 'positive',
      message: 'User added',
      caption: `Provisioning ${store.affectedLocks} lock${store.affectedLocks === 1 ? '' : 's'}`,
    });
    name.value = '';
    email.value = '';
    store.close();
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not add user',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    saving.value = false;
  }
}

const credRows = computed(() => [
  { key: 'pin' as const, label: 'Generate pin code', sub: 'A unique 4–6 digit code for this user' },
  {
    key: 'card' as const,
    label: 'Assign RFID card from pool',
    sub: `${spareCards.length} spare cards available`,
  },
  { key: 'app' as const, label: 'Send app invite', sub: 'Email an unlock-by-app invitation' },
]);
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
.kp-credrow {
  gap: 8px;
  padding: 9px 14px;
  background: var(--kp-surface-2);
  border: 1px solid var(--kp-line-2);
  border-radius: 9px;
  cursor: pointer;
}
.kp-credrow__label {
  font-size: 12.5px;
  font-weight: 500;
}
.kp-credrow__sub {
  font-size: 11px;
  color: var(--kp-faint);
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
.kp-modal__note {
  background: var(--kp-accent-soft);
  border: 1px solid var(--kp-accent-border);
  border-radius: 9px;
  padding: 11px 14px;
  font-size: 12px;
  color: var(--kp-accent-deep);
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
