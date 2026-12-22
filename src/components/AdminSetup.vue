<template>
  <div class="kp-authscreen column items-center justify-center">
    <div class="kp-authcard column">
      <div class="kp-authcard__logo">◆</div>
      <div class="kp-authcard__title">Create your organisation</div>
      <div class="kp-authcard__body">
        {{
          auth.isLoggedIn
            ? 'Your account isn’t attached to an organisation yet. Name yours to get started.'
            : 'Set up a new organisation and its first administrator — the Owner — to manage bookings, users, locks and gateways.'
        }}
      </div>

      <label class="kp-flabel">Organisation name</label>
      <input
        v-model="orgName"
        class="kp-input q-mb-md"
        placeholder="e.g. Riverside Convention Centre"
        @keyup.enter="submit"
      />

      <template v-if="!auth.isLoggedIn">
      <label class="kp-flabel">Full name</label>
      <input
        v-model="name"
        class="kp-input q-mb-md"
        placeholder="e.g. Alex Mercer"
        @keyup.enter="submit"
      />

      <label class="kp-flabel">Email</label>
      <input
        v-model="email"
        type="email"
        autocomplete="username"
        class="kp-input q-mb-md"
        placeholder="alex@example.com"
        @keyup.enter="submit"
      />

      <label class="kp-flabel">Password</label>
      <input
        v-model="password"
        type="password"
        autocomplete="new-password"
        class="kp-input q-mb-md"
        placeholder="At least 6 characters"
        @keyup.enter="submit"
      />

      <label class="kp-flabel">Confirm password</label>
      <input
        v-model="confirm"
        type="password"
        autocomplete="new-password"
        class="kp-input q-mb-lg"
        placeholder="Re-enter password"
        @keyup.enter="submit"
      />
      </template>

      <q-btn
        unelevated
        no-caps
        color="primary"
        :loading="busy"
        :disable="!canSubmit"
        :label="auth.isLoggedIn ? 'Create organisation' : 'Create organisation & sign in'"
        class="kp-authcard__btn"
        @click="submit"
      />
      <div v-if="!auth.isLoggedIn" class="kp-authcard__alt">
        Already have an account? <a href="#" @click.prevent="emit('login')">Sign in</a>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuasar } from 'quasar';
import { useAuthStore } from '@/stores/auth';
import { createOrg } from '@/services/admins';

const emit = defineEmits<{ login: [] }>();
const $q = useQuasar();
const auth = useAuthStore();

const orgName = ref('');
const name = ref('');
const email = ref('');
const password = ref('');
const confirm = ref('');
const busy = ref(false);

const emailOk = computed(() => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim()));
const passwordOk = computed(() => password.value.length >= 6);
const confirmOk = computed(() => confirm.value === password.value);
const canSubmit = computed(
  () =>
    orgName.value.trim().length > 0 &&
    (auth.isLoggedIn ||
      (name.value.trim().length > 0 && emailOk.value && passwordOk.value && confirmOk.value)),
);

async function submit() {
  if (!canSubmit.value || busy.value) return;
  busy.value = true;
  try {
    // Creating the account signs the new admin in; the org + their profile
    // follow, after which the app gate (profile → orgId) shows the dashboard.
    const user = auth.isLoggedIn
      ? auth.user!
      : await auth.createAccount(email.value, password.value, name.value);
    await createOrg({
      uid: user.uid,
      name: user.displayName || name.value,
      email: user.email || email.value,
      orgName: orgName.value,
    });
    $q.notify({ type: 'positive', message: 'Organisation created', caption: orgName.value.trim() });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not create organisation',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped lang="scss">
.kp-authscreen {
  min-height: 100vh;
  width: 100%;
  background: var(--kp-bg);
  // Keep the card off the notch / home indicator on Capacitor.
  padding: var(--kp-safe-top) var(--kp-safe-right) var(--kp-safe-bottom) var(--kp-safe-left);
}
.kp-authcard {
  width: 420px;
  max-width: 92vw;
  background: var(--kp-surface);
  border: 1px solid var(--kp-line);
  border-radius: 14px;
  padding: 40px 36px;
}
.kp-authcard__logo {
  width: 48px;
  height: 48px;
  border-radius: 11px;
  background: var(--kp-accent);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 22px;
  margin-bottom: 18px;
}
.kp-authcard__title {
  font-size: 18px;
  font-weight: 600;
  margin-bottom: 8px;
}
.kp-authcard__body {
  font-size: 13px;
  color: var(--kp-muted);
  line-height: 1.6;
  margin-bottom: 22px;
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
.kp-authcard__btn {
  padding: 8px 20px;
}
.kp-authcard__alt {
  margin-top: 16px;
  font-size: 12px;
  color: var(--kp-muted);
  a {
    color: var(--kp-accent);
  }
}
</style>
