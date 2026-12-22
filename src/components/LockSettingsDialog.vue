<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">Lock settings</div>
          <div class="kp-modal__sub kp-mono">{{ lock?.mac }}</div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <div class="kp-set q-mb-md">
          <div class="kp-set__row row items-center no-wrap">
            <div class="col">
              <div class="kp-set__label">Capabilities</div>
              <div class="kp-set__hint">
                {{
                  lock?.featuresAt
                    ? `Last checked ${lock.featuresAt.toDate().toLocaleString()}`
                    : 'Last check time not recorded.'
                }}
              </div>
              <div v-if="refreshPending" class="kp-set__hint">Refresh queued — waiting for a gateway.</div>
            </div>
            <q-btn
              flat
              no-caps
              label="Refresh capabilities"
              :disable="busy || refreshPending"
              @click="refreshCapabilities"
            />
          </div>
        </div>
        <div class="kp-modal__section">Behaviour</div>

        <!-- Auto-lock -->
        <div class="kp-set">
          <div class="kp-set__row row items-center no-wrap">
            <div class="col">
              <div class="kp-set__label">Auto-lock</div>
              <div class="kp-set__hint">Re-lock automatically a set time after unlocking.</div>
            </div>
            <q-toggle v-model="form.autoLockEnabled" color="primary" :disable="busy" />
          </div>
          <div v-if="form.autoLockEnabled" class="kp-set__sub">
            <label class="kp-flabel">Re-lock after</label>
            <select v-model.number="form.autoLockSeconds" class="kp-input" :disabled="busy">
              <option v-for="o in autoLockOptions" :key="o.v" :value="o.v">{{ o.label }}</option>
            </select>
          </div>
        </div>

        <div class="kp-set">
          <div class="kp-set__row row items-center no-wrap">
            <div class="col">
              <label for="lockout-enabled" class="kp-set__label">Failed-attempt lockout</label>
              <div class="kp-set__hint">
                {{
                  supportsLockout
                    ? 'Temporarily block access after repeated failed attempts. Turning this off allows unlimited attempts.'
                    : 'This lock has not reported support. You can try sending the setting anyway; it may reject or ignore it.'
                }}
              </div>
            </div>
            <select
              v-if="canWriteLockout"
              id="lockout-enabled"
              v-model="form.lockoutEnabled"
              class="kp-input kp-input--inline"
              :disabled="busy"
            >
              <option :value="null" disabled>Unknown</option>
              <option :value="false">Off</option>
              <option :value="true">On</option>
            </select>
          </div>
          <q-checkbox
            v-if="!supportsLockout"
            v-model="tryLockout"
            :disable="busy"
            label="Try lockout settings anyway"
          />
          <div v-if="tryLockout && !supportsLockout" class="kp-set__hint">
            An accepted command does not prove the lock applies it. Check at the door.
            Turning lockout off allows unlimited attempts.
          </div>
          <div v-if="canWriteLockout && form.lockoutEnabled" class="kp-set__sub">
            <label for="lockout-attempts" class="kp-flabel">Failed attempts (1–50)</label>
            <input
              id="lockout-attempts"
              v-model.number="form.lockoutAttempts"
              type="number"
              min="1"
              max="50"
              step="1"
              class="kp-input"
              :disabled="busy"
            />
            <label for="lockout-minutes" class="kp-flabel q-mt-sm">Lockout duration (1–15 minutes)</label>
            <input
              id="lockout-minutes"
              v-model.number="form.lockoutMinutes"
              type="number"
              min="1"
              max="15"
              step="1"
              class="kp-input"
              :disabled="busy"
            />
            <div v-if="lockoutError" class="kp-set__hint" role="alert">{{ lockoutError }}</div>
          </div>
        </div>

        <!-- Passage mode (read-only: the Passage Mode page owns the window set).
             Only on locks that advertise the feature; the auto-unlock row only on
             the (rarer) models that implement it — others ACK the bit and ignore it. -->
        <div v-if="supportsPassage" class="kp-set">
          <div class="kp-set__row row items-center no-wrap">
            <div class="col">
              <div class="kp-set__label">Passage mode</div>
              <div class="kp-set__hint">{{ passageSummary }}</div>
            </div>
            <router-link class="kp-link" :to="{ name: 'passage' }" @click="open = false">
              Manage
            </router-link>
          </div>
          <div v-if="supportsAutoUnlock" class="kp-set__row row items-center no-wrap">
            <div class="col">
              <div class="kp-set__label">Unlock at the start of each window</div>
              <div class="kp-set__hint">
                The lock throws the bolt itself when a window opens, instead of waiting for
                the first person to unlock it. Not on every model — if the lock rejects it,
                the save reports a failure.
              </div>
            </div>
            <q-toggle v-model="form.passageAutoUnlock" color="primary" :disable="busy" />
          </div>
        </div>

        <!-- Sound -->
        <div class="kp-set">
          <div class="kp-set__row row items-center no-wrap">
            <div class="col">
              <div class="kp-set__label">Lock sound</div>
              <div class="kp-set__hint">Beep volume for keypad / unlock feedback.</div>
            </div>
            <select v-model.number="form.soundVolume" class="kp-input kp-input--inline" :disabled="busy">
              <option v-for="o in soundOptions" :key="o.v" :value="o.v">{{ o.label }}</option>
            </select>
          </div>
        </div>

        <!-- Privacy lock -->
        <div class="kp-set">
          <div class="kp-set__row row items-center no-wrap">
            <div class="col">
              <div class="kp-set__label">Privacy lock</div>
              <div class="kp-set__hint">Block remote unlock while the inside is locked.</div>
            </div>
            <q-toggle v-model="form.privacyLock" color="primary" :disable="busy" />
          </div>
        </div>

        <!-- Reset button -->
        <div class="kp-set">
          <div class="kp-set__row row items-center no-wrap">
            <div class="col">
              <div class="kp-set__label">Reset button</div>
              <div class="kp-set__hint">Allow the physical reset button on the lock body.</div>
            </div>
            <q-toggle v-model="form.resetButton" color="primary" :disable="busy" />
          </div>
        </div>

        <div class="kp-modal__section q-mt-lg">Keypad</div>

        <!-- Backlight duration -->
        <div class="kp-set">
          <div class="kp-set__row row items-center no-wrap">
            <div class="col">
              <div class="kp-set__label">Backlight duration</div>
              <div class="kp-set__hint">
                How long the keypad light stays on once it wakes. This does not affect how easily
                it wakes.
              </div>
            </div>
            <select v-model.number="form.lampSeconds" class="kp-input kp-input--inline" :disabled="busy">
              <option v-for="o in lampOptions" :key="o.v" :value="o.v">{{ o.label }}</option>
            </select>
          </div>
        </div>

        <div class="kp-modal__section q-mt-lg">Radio</div>

        <!-- BLE advertising interval -->
        <div class="kp-set">
          <div class="kp-set__row row items-center no-wrap">
            <div class="col">
              <div class="kp-set__label">Bluetooth advertising</div>
              <div class="kp-set__hint">
                How often the lock announces itself. Shorter means a gateway finds it sooner, at
                some battery cost.
              </div>
            </div>
            <select v-model.number="form.advertisingSeconds" class="kp-input kp-input--inline" :disabled="busy">
              <option v-for="o in advertisingOptions" :key="o.v" :value="o.v">{{ o.label }}</option>
            </select>
          </div>
        </div>

        <div class="kp-set__note q-mt-sm">
          Changes are sent to the lock through the nearest gateway in range and take effect once applied.
          Not every lock model supports every setting — one that isn't supported will report back as failed.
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
            :disable="!dirty || busy || !!lockoutError"
            label="Apply changes"
            @click="save"
          />
        </div>
      </div>
    </div>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { useAuthStore } from '@/stores/auth';
import {
  applyLockSetting,
  advertisingIntervalValue,
  lockoutValue,
  parseLockout,
  LOCK_PARAMS,
  type LockSettingAction,
} from '@/services/locks';
import { LOCK_FEATURE, lockSupports } from '@/data/access-control';

const props = defineProps<{ lockId: string }>();
const open = defineModel<boolean>({ default: false });

const $q = useQuasar();
const data = useDataStore();
const auth = useAuthStore();

const lock = computed(() => data.lockById(props.lockId));
const lockState = computed(() => data.lockStateById(props.lockId));

// Read-only mirror of what the lock last confirmed — the window set is owned by
// the Passage Mode page (one writer per setting; a toggle here would clobber it).
const passageSummary = computed(() => {
  const spec = lock.value?.settings?.passageWindows;
  if (spec === undefined)
    return 'Keep the lock open on a schedule. Set up windows on the Passage Mode page.';
  if (spec === '0') return 'No passage windows — the lock is never held open.';
  const windows = spec
    .split(';')
    .map((w) => /^[0-9a-f]{2}:(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(w))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => `${m[1]}:${m[2]}–${m[3]}:${m[4]}`);
  return windows.length ? `Open ${windows.join(', ')}` : 'Open all day, every day.';
});

const supportsPassage = computed(
  () => !!lock.value && lockSupports(lock.value, LOCK_FEATURE.PASSAGE_MODE, true),
);
const supportsAutoUnlock = computed(
  () => !!lock.value && lockSupports(lock.value, LOCK_FEATURE.PASSAGE_AUTO_UNLOCK),
);
const supportsLockout = computed(
  () => !!lock.value && lockSupports(lock.value, LOCK_FEATURE.LOCKOUT),
);
const tryLockout = ref(false);
const canWriteLockout = computed(() => supportsLockout.value || tryLockout.value);
const refreshPending = computed(() =>
  (lockState.value?.ops ?? []).some((op) => op.action === 'read_features' && op.state === 'pending'),
);

const busy = ref(false);

const autoLockOptions = [
  { v: 5, label: '5 seconds' },
  { v: 10, label: '10 seconds' },
  { v: 15, label: '15 seconds' },
  { v: 30, label: '30 seconds' },
  { v: 60, label: '1 minute' },
  { v: 180, label: '3 minutes' },
  { v: 300, label: '5 minutes' },
];

const soundOptions = [
  { v: 0, label: 'Off (muted)' },
  { v: 1, label: 'Level 1 (quiet)' },
  { v: 2, label: 'Level 2' },
  { v: 3, label: 'Level 3' },
  { v: 4, label: 'Level 4' },
  { v: 5, label: 'Level 5 (loud)' },
];

const lampOptions = [
  { v: 3, label: '3 seconds' },
  { v: 5, label: '5 seconds' },
  { v: 10, label: '10 seconds' },
  { v: 15, label: '15 seconds' },
  { v: 30, label: '30 seconds' },
];

// The lock takes the interval as one byte of tenths of a second, so 25.5s is the
// ceiling; these are the useful end of that range.
const advertisingOptions = [
  { v: 0.5, label: '0.5 s (most responsive)' },
  { v: 1, label: '1 second' },
  { v: 2, label: '2 seconds' },
  { v: 3, label: '3 seconds' },
  { v: 5, label: '5 seconds (best battery)' },
];

type Form = {
  lockoutEnabled: boolean | null;
  lockoutAttempts: number;
  lockoutMinutes: number;
  lockoutModes: number;
  autoLockEnabled: boolean;
  autoLockSeconds: number;
  soundVolume: number;
  privacyLock: boolean;
  resetButton: boolean;
  passageAutoUnlock: boolean;
  lampSeconds: number;
  advertisingSeconds: number;
};

const form = reactive<Form>(blankForm());
// Snapshot of the prefilled values; Save dispatches only the fields the user changed,
// so settings the lock has never confirmed aren't pushed with a placeholder default.
const initial = reactive<Form>(blankForm());

function blankForm(): Form {
  return {
    lockoutEnabled: null,
    lockoutAttempts: 5,
    lockoutMinutes: 5,
    lockoutModes: 7,
    autoLockEnabled: false,
    autoLockSeconds: 30,
    soundVolume: 3,
    privacyLock: false,
    resetButton: false,
    passageAutoUnlock: false,
    lampSeconds: 5,
    advertisingSeconds: 1,
  };
}

function prefill(): Form {
  const s = lock.value?.settings ?? {};
  const autoSecs = typeof s.autoLockSeconds === 'number' ? s.autoLockSeconds : undefined;
  // The advertising interval is mirrored as the raw param payload ("25" tenths).
  const advTenths = Number(s.params?.[String(LOCK_PARAMS.advertisingInterval)]);
  const lockout = parseLockout(s.params?.[String(LOCK_PARAMS.lockout)]);
  return {
    lockoutEnabled: lockout?.enabled ?? null,
    lockoutAttempts: lockout?.attempts || 5,
    lockoutMinutes: lockout?.minutes || 5,
    lockoutModes: lockout?.modes || 7,
    autoLockEnabled: (autoSecs ?? 0) > 0,
    autoLockSeconds: autoSecs && autoSecs > 0 ? autoSecs : 30,
    soundVolume: typeof s.soundVolume === 'number' ? s.soundVolume : 3,
    privacyLock: s.privacyLock ?? false,
    resetButton: s.resetButton ?? false,
    passageAutoUnlock: s.passageAutoUnlock ?? false,
    lampSeconds: typeof s.lampSeconds === 'number' ? s.lampSeconds : 5,
    advertisingSeconds: Number.isFinite(advTenths) && advTenths > 0 ? advTenths / 10 : 1,
  };
}

// Prefill from the lock each time the dialog opens (covers the first open too).
watch(
  open,
  (v) => {
    if (!v) return;
    tryLockout.value = false;
    Object.assign(initial, prefill());
    Object.assign(form, initial);
  },
  { immediate: true },
);

const autoLockValue = (f: Form) => (f.autoLockEnabled ? f.autoLockSeconds : 0);
const lockoutChanged = computed(
  () =>
    canWriteLockout.value &&
    (form.lockoutEnabled !== initial.lockoutEnabled ||
      (form.lockoutEnabled === true &&
        (form.lockoutAttempts !== initial.lockoutAttempts ||
          form.lockoutMinutes !== initial.lockoutMinutes))),
);
const lockoutError = computed(() => {
  if (!lockoutChanged.value || form.lockoutEnabled !== true) return '';
  try {
    lockoutValue(true, form.lockoutAttempts, form.lockoutMinutes, form.lockoutModes);
    return '';
  } catch (e) {
    return (e as Error).message;
  }
});

const dirty = computed(
  () =>
    lockoutChanged.value ||
    autoLockValue(form) !== autoLockValue(initial) ||
    form.soundVolume !== initial.soundVolume ||
    form.privacyLock !== initial.privacyLock ||
    form.resetButton !== initial.resetButton ||
    form.passageAutoUnlock !== initial.passageAutoUnlock ||
    form.lampSeconds !== initial.lampSeconds ||
    form.advertisingSeconds !== initial.advertisingSeconds,
);

/** Build the (action, value) writes for whatever the user actually changed. */
function pendingWrites(): Array<{ action: LockSettingAction; value: string }> {
  const writes: Array<{ action: LockSettingAction; value: string }> = [];
  if (lockoutChanged.value && form.lockoutEnabled !== null) {
    writes.push({
      action: 'set_param',
      value: lockoutValue(
        form.lockoutEnabled,
        form.lockoutAttempts,
        form.lockoutMinutes,
        form.lockoutModes,
      ),
    });
  }
  if (autoLockValue(form) !== autoLockValue(initial)) {
    writes.push({ action: 'set_auto_lock', value: String(autoLockValue(form)) });
  }
  if (form.soundVolume !== initial.soundVolume) {
    writes.push({ action: 'set_sound', value: String(form.soundVolume) });
  }
  // Privacy lock, reset button and passage auto-unlock share one frame, and the
  // gateway only changes the positions PRESENT in the value — so send every
  // position up to the last one we own, never a suffix. The third is omitted on
  // locks without the feature, leaving that bit alone.
  if (
    form.privacyLock !== initial.privacyLock ||
    form.resetButton !== initial.resetButton ||
    (supportsAutoUnlock.value && form.passageAutoUnlock !== initial.passageAutoUnlock)
  ) {
    writes.push({
      action: 'set_switch',
      value:
        (form.privacyLock ? '1' : '0') +
        (form.resetButton ? '1' : '0') +
        (supportsAutoUnlock.value ? (form.passageAutoUnlock ? '1' : '0') : ''),
    });
  }
  if (form.lampSeconds !== initial.lampSeconds) {
    writes.push({ action: 'set_lamp', value: String(form.lampSeconds) });
  }
  if (form.advertisingSeconds !== initial.advertisingSeconds) {
    writes.push({ action: 'set_param', value: advertisingIntervalValue(form.advertisingSeconds) });
  }
  return writes;
}

async function refreshCapabilities() {
  if (busy.value || refreshPending.value) return;
  busy.value = true;
  // Correlate this refresh with its result, not an older read_features success.
  const write = { action: 'read_features' as const, value: crypto.randomUUID() };
  try {
    await applyLockSetting(
      props.lockId, write.action, write.value, auth.email || auth.displayName || 'admin',
    );
    awaitSettlement([write]);
  } catch (e) {
    busy.value = false;
    $q.notify({
      type: 'negative',
      message: 'Could not request capability refresh',
      caption: e instanceof Error ? e.message : String(e),
    });
  }
}

async function save() {
  if (!dirty.value || busy.value || lockoutError.value) return;
  const writes = pendingWrites();
  if (!writes.length) return;
  const by = auth.email || auth.displayName || 'admin';
  busy.value = true;
  try {
    await Promise.all(writes.map((w) => applyLockSetting(props.lockId, w.action, w.value, by)));
  } catch (e) {
    busy.value = false;
    $q.notify({
      type: 'negative',
      message: 'Could not send lock settings',
      caption: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  awaitSettlement(writes);
}

/**
 * Watch each requested action/value until it is done or parked. Different parameters
 * share set_param, and an absent op may not have been queued yet. Falls back to a
 * "will apply shortly" notice if no gateway picks the job up within the window.
 */
function awaitSettlement(writes: Array<{ action: LockSettingAction; value: string }>): void {
  const remaining = new Set(writes);
  const refreshing = writes.some((w) => w.action === 'read_features');
  // eslint-disable-next-line prefer-const -- assigned below; the watch closes over it first
  let timer: ReturnType<typeof setTimeout>;
  const failures: string[] = [];

  const finish = (timedOut: boolean) => {
    clearTimeout(timer);
    stop();
    busy.value = false;
    if (failures.length) {
      $q.notify({
        type: 'negative',
        message: refreshing ? 'Capability refresh failed' : 'Some settings failed',
        caption: failures.join('; '),
      });
    } else if (timedOut) {
      $q.notify({
        type: 'info',
        message: refreshing
          ? 'Capability refresh queued — waiting for a gateway.'
          : 'Settings queued — they’ll apply when a gateway is in range.',
      });
    } else {
      $q.notify({
        type: 'positive',
        message: refreshing ? 'Capabilities refreshed' : 'Lock accepted settings',
        ...(!refreshing && tryLockout.value && !supportsLockout.value
          ? { caption: 'Check at the door: this lock may acknowledge unsupported settings without applying them.' }
          : {}),
      });
    }
    if (!refreshing) open.value = false;
  };

  const stop = watch(
    () => lockState.value?.ops,
    (ops) => {
      for (const write of [...remaining]) {
        const op = (ops ?? []).find(
          (o) => o.action === write.action && o.payload?.value === write.value,
        );
        if (op && op.state !== 'pending') {
          remaining.delete(write);
          if (op.state === 'parked') {
            failures.push(`${labelFor(write.action, write.value)}: ${op.lastError ?? 'failed'}`);
          }
        }
      }
      if (remaining.size === 0) finish(false);
    },
    { deep: true },
  );

  timer = setTimeout(() => finish(true), 12000);
}

function labelFor(action: string, value: string): string {
  switch (action) {
    case 'read_features':
      return 'Refresh capabilities';
    case 'set_auto_lock':
      return 'Auto-lock';
    case 'set_passage_mode':
      return 'Passage mode';
    case 'set_sound':
      return 'Lock sound';
    case 'set_switch':
      return 'Privacy / reset / auto-unlock';
    case 'set_lamp':
      return 'Backlight duration';
    case 'set_sensitivity':
      return 'Touch sensitivity';
    case 'set_param':
      return value.startsWith(`${LOCK_PARAMS.lockout}:`)
        ? 'Failed-attempt lockout'
        : 'Bluetooth advertising';
    default:
      return action;
  }
}
</script>

<style scoped lang="scss">
.kp-modal {
  width: 460px;
  max-width: 92vw;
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
.kp-set {
  padding: 12px 0;
  border-bottom: 1px solid var(--kp-line-2);
  &:last-of-type {
    border-bottom: none;
  }
}
.kp-set__row {
  gap: 12px;
}
.kp-set__label {
  font-size: 13px;
  font-weight: 600;
  color: var(--kp-ink-2);
}
.kp-set__hint {
  font-size: 11px;
  color: var(--kp-faint);
  margin-top: 2px;
}
.kp-set__sub {
  margin-top: 10px;
}
.kp-set__note {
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
  background: #fff;
  outline: none;
  &:focus {
    border-color: var(--kp-accent-border);
  }
}
.kp-input--inline {
  width: auto;
  min-width: 150px;
}
.kp-btn-ghost {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12.5px;
}
</style>
