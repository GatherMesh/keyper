<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">Invite administrator</div>
          <div class="kp-modal__sub">Create a login for a new team member</div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <div class="kp-modal__note q-mb-md">
          The account is created immediately — share the email and temporary password with the new
          administrator so they can sign in. Their master passcode is provisioned onto every lock.
        </div>

        <div class="q-mb-md">
          <label class="kp-flabel">Full name</label>
          <input
            v-model="name"
            type="text"
            class="kp-input"
            placeholder="e.g. Alex Mercer"
            :disabled="busy"
          />
        </div>

        <div class="q-mb-md">
          <label class="kp-flabel">Email</label>
          <input
            v-model="email"
            type="email"
            class="kp-input"
            placeholder="alex@example.com"
            :disabled="busy"
          />
        </div>

        <div class="q-mb-md">
          <label class="kp-flabel">Role</label>
          <select v-model="role" class="kp-input" :disabled="busy">
            <option value="Administrator">Administrator — bookings, users &amp; hardware</option>
            <option value="Operator">Operator — view &amp; issue credentials only</option>
            <option value="Owner">Owner — everything, including billing &amp; admins</option>
          </select>
        </div>

        <div class="q-mb-md">
          <label class="kp-flabel">Temporary password</label>
          <input
            v-model="password"
            type="text"
            autocomplete="off"
            class="kp-input"
            placeholder="At least 6 characters"
            :disabled="busy"
          />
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
            :disable="!complete"
            label="Create administrator"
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
import { inviteAdmin, type AdminRole } from '@/services/admins';

const open = defineModel<boolean>({ default: false });

const $q = useQuasar();

const name = ref('');
const email = ref('');
const role = ref<AdminRole>('Administrator');
const password = ref('');
const busy = ref(false);

const emailOk = computed(() => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim()));
const complete = computed(
  () => name.value.trim().length > 0 && emailOk.value && password.value.length >= 6,
);

// Blank the form each time the dialog opens so a second invite doesn't inherit
// the previous one's details.
watch(open, (v) => {
  if (!v) return;
  name.value = '';
  email.value = '';
  role.value = 'Administrator';
  password.value = '';
});

async function submit() {
  if (!complete.value || busy.value) return;
  busy.value = true;
  try {
    await inviteAdmin({
      name: name.value,
      email: email.value,
      password: password.value,
      role: role.value,
    });
    $q.notify({
      type: 'positive',
      message: 'Administrator created',
      caption: email.value.trim(),
    });
    open.value = false;
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not create administrator',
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
.kp-modal__note {
  background: var(--kp-surface-2);
  border: 1px solid var(--kp-line-2);
  border-radius: 9px;
  padding: 11px 14px;
  font-size: 12px;
  color: var(--kp-muted);
  line-height: 1.55;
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
  background: #fff;
  &:focus {
    border-color: var(--kp-accent-border);
  }
}
.kp-btn-ghost {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12.5px;
}
</style>
