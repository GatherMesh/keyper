<template>
  <div class="kp-authscreen column items-center justify-center">
    <div class="kp-authcard column">
      <div class="kp-authcard__logo">◆</div>
      <div class="kp-authcard__title">Sign in</div>
      <div class="kp-authcard__body">
        Administrator access. Enter your email and password to continue.
      </div>

      <label class="kp-flabel">Email</label>
      <input
        v-model="email"
        type="email"
        autocomplete="username"
        class="kp-input q-mb-md"
        placeholder="you@example.com"
        @keyup.enter="submit"
      />

      <label class="kp-flabel">Password</label>
      <input
        v-model="password"
        type="password"
        autocomplete="current-password"
        class="kp-input q-mb-md"
        placeholder="Your password"
        @keyup.enter="submit"
      />

      <div v-if="error" class="kp-authcard__error q-mb-md">{{ error }}</div>

      <q-btn
        unelevated
        no-caps
        color="primary"
        :loading="busy"
        :disable="!canSubmit"
        label="Sign in"
        class="kp-authcard__btn"
        @click="submit"
      />
      <div v-if="!managed" class="kp-authcard__alt">
        New here? <a href="#" @click.prevent="emit('setup')">Create an organisation</a>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useAuthStore } from '@/stores/auth';

const emit = defineEmits<{ setup: [] }>();
const auth = useAuthStore();
const managed = import.meta.env.KEYPER_STACK;

const email = ref('');
const password = ref('');
const busy = ref(false);
const error = ref('');

const emailOk = computed(() => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim()));
const canSubmit = computed(() => emailOk.value && password.value.length > 0);

/** Map Firebase auth error codes to a single friendly message. */
function friendly(e: unknown): string {
  const code = (e as { code?: string })?.code ?? '';
  if (
    code === 'auth/invalid-credential' ||
    code === 'auth/wrong-password' ||
    code === 'auth/user-not-found'
  ) {
    return 'Incorrect email or password.';
  }
  if (code === 'auth/too-many-requests') {
    return 'Too many attempts. Try again later.';
  }
  return e instanceof Error ? e.message : 'Could not sign in.';
}

async function submit() {
  if (!canSubmit.value || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await auth.login(email.value, password.value);
    // The auth gate (MainLayout) reveals the app once the session is non-anonymous.
  } catch (e) {
    error.value = friendly(e);
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped lang="scss">
.kp-authcard__alt {
  margin-top: 16px;
  font-size: 12px;
  color: var(--kp-muted);
  a {
    color: var(--kp-accent);
  }
}
.kp-authscreen {
  min-height: 100vh;
  width: 100%;
  background: var(--kp-bg);
  // Keep the card off the notch / home indicator on Capacitor.
  padding: var(--kp-safe-top) var(--kp-safe-right) var(--kp-safe-bottom) var(--kp-safe-left);
}
.kp-authcard {
  width: 400px;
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
.kp-authcard__error {
  font-size: 12px;
  color: var(--kp-red);
  background: rgba(192, 83, 63, 0.08);
  border: 1px solid rgba(192, 83, 63, 0.25);
  border-radius: 8px;
  padding: 8px 12px;
}
.kp-authcard__btn {
  padding: 8px 20px;
}
</style>
