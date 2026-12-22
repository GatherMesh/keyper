<template>
  <div class="kp-card q-pa-md">
    <div class="row items-center justify-between no-wrap q-mb-sm">
      <div class="kp-meta__title" style="margin-bottom: 0">Zone controls</div>
      <span
        v-if="adoptedLocks.length"
        class="kp-statuschip"
        :style="{ color: 'var(--kp-muted)', background: 'var(--kp-surface-2)' }"
      >
        {{ adoptedLocks.length }} lock{{ adoptedLocks.length > 1 ? 's' : '' }}
      </span>
    </div>

    <!-- Unlock all doors -->
    <div class="kp-zc__note q-mb-sm">
      Sends an open command to every adopted lock in this zone via the nearest gateway in range.
    </div>
    <q-btn
      unelevated
      no-caps
      icon="lock_open"
      class="kp-btn-unlock full-width"
      label="Unlock all doors"
      :loading="unlocking"
      :disable="!adoptedLocks.length"
      @click="confirmUnlockAll"
    />

    <!-- Auto-lock -->
    <div class="kp-zc__divider" />
    <div class="kp-set__row row items-center no-wrap">
      <div class="col">
        <div class="kp-set__label">Auto-lock</div>
        <div class="kp-zc__note">Re-lock automatically a set time after unlocking.</div>
      </div>
      <q-toggle v-model="autoLockEnabled" color="primary" :disable="applying || !adoptedLocks.length" />
    </div>
    <div v-if="autoLockEnabled" class="q-mt-sm">
      <label class="kp-flabel">Re-lock after</label>
      <select v-model.number="autoLockSeconds" class="kp-input" :disabled="applying">
        <option v-for="o in autoLockOptions" :key="o.v" :value="o.v">{{ o.label }}</option>
      </select>
    </div>
    <q-btn
      unelevated
      no-caps
      icon="schedule"
      class="kp-btn-ghost full-width q-mt-md"
      :label="autoLockEnabled ? 'Enable auto-lock on all' : 'Disable auto-lock on all'"
      :loading="applying"
      :disable="!adoptedLocks.length"
      @click="confirmAutoLock"
    />

    <div v-if="!adoptedLocks.length" class="kp-zc__note q-mt-sm">
      None of this zone's locks have been adopted yet, so they can't be controlled remotely.
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { useAuthStore } from '@/stores/auth';
import { unlockLock, applyLockSetting } from '@/services/locks';
import type { Lock } from '@/data/access-control';

const props = defineProps<{ locks: Lock[]; zoneName: string }>();

const $q = useQuasar();
const data = useDataStore();
const auth = useAuthStore();

// Only adopted locks hold the admin credentials a gateway needs to drive them; an
// unadopted lock would no-op on the backend, so we target (and count) just these.
const adoptedLocks = computed(() => props.locks.filter((l) => l.adopted !== false));

// Default to a 5s re-lock window, matching the requested zone default.
const autoLockEnabled = ref(true);
const autoLockSeconds = ref(5);
const autoLockOptions = [
  { v: 5, label: '5 seconds' },
  { v: 10, label: '10 seconds' },
  { v: 15, label: '15 seconds' },
  { v: 30, label: '30 seconds' },
  { v: 60, label: '1 minute' },
  { v: 180, label: '3 minutes' },
  { v: 300, label: '5 minutes' },
];

const unlocking = ref(false);
const applying = ref(false);

const lockName = (id: string) => data.lockById(id)?.name ?? id;

// ── Unlock all doors ──
function confirmUnlockAll() {
  const targets = adoptedLocks.value;
  if (!targets.length || unlocking.value) return;
  $q.dialog({
    title: 'Unlock all doors',
    message: `Send an unlock command to all ${targets.length} adopted lock${
      targets.length > 1 ? 's' : ''
    } in “${props.zoneName}”? Each door opens once a nearby gateway reaches its lock.`,
    persistent: true,
    ok: { label: 'Unlock all', unelevated: true, color: 'primary', noCaps: true },
    cancel: { label: 'Cancel', flat: true, noCaps: true },
  }).onOk(() => {
    void unlockAll();
  });
}

async function unlockAll() {
  const targets = adoptedLocks.value;
  if (!targets.length || unlocking.value) return;
  unlocking.value = true;
  try {
    await Promise.all(targets.map((l) => unlockLock(l.id)));
  } catch (e) {
    unlocking.value = false;
    $q.notify({
      type: 'negative',
      message: 'Could not request unlock',
      caption: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  $q.notify({
    type: 'info',
    message: `Unlocking ${targets.length} door${targets.length > 1 ? 's' : ''} — nearby gateways will open them.`,
  });
  awaitSettlement(
    targets.map((l) => l.id),
    'unlock',
    unlocking,
    'door',
    'Doors unlocked.',
    'Unlock is taking longer than expected — it will run as gateways reach the locks.',
  );
}

// ── Auto-lock on all ──
function confirmAutoLock() {
  const targets = adoptedLocks.value;
  if (!targets.length || applying.value) return;
  const enabling = autoLockEnabled.value;
  const after = autoLockOptions.find((o) => o.v === autoLockSeconds.value)?.label ?? `${autoLockSeconds.value}s`;
  $q.dialog({
    title: enabling ? 'Enable auto-lock' : 'Disable auto-lock',
    message: enabling
      ? `Re-lock all ${targets.length} lock${targets.length > 1 ? 's' : ''} in “${props.zoneName}” ${after} after each unlock?`
      : `Turn auto-lock off on all ${targets.length} lock${targets.length > 1 ? 's' : ''} in “${props.zoneName}”?`,
    persistent: true,
    ok: { label: enabling ? 'Enable' : 'Disable', unelevated: true, color: 'primary', noCaps: true },
    cancel: { label: 'Cancel', flat: true, noCaps: true },
  }).onOk(() => {
    void applyAutoLock();
  });
}

async function applyAutoLock() {
  const targets = adoptedLocks.value;
  if (!targets.length || applying.value) return;
  // set_auto_lock takes seconds; "0" disables auto-lock.
  const value = String(autoLockEnabled.value ? autoLockSeconds.value : 0);
  const by = auth.email || auth.displayName || 'admin';
  applying.value = true;
  try {
    await Promise.all(targets.map((l) => applyLockSetting(l.id, 'set_auto_lock', value, by)));
  } catch (e) {
    applying.value = false;
    $q.notify({
      type: 'negative',
      message: 'Could not send auto-lock setting',
      caption: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  $q.notify({
    type: 'info',
    message: `${autoLockEnabled.value ? 'Enabling' : 'Disabling'} auto-lock on ${targets.length} lock${
      targets.length > 1 ? 's' : ''
    }…`,
  });
  awaitSettlement(
    targets.map((l) => l.id),
    'set_auto_lock',
    applying,
    'lock',
    'Auto-lock applied to all locks.',
    'Auto-lock queued — it will apply as gateways reach the locks.',
  );
}

/**
 * Hold the busy flag until every targeted lock's matching op has left `pending`.
 * Mirrors the single-lock flow on LockDetailPage: a lock settles when its op
 * reaches done/parked, or transitions pending → gone (the reconciler drops a
 * converged op). We require the op to have been seen pending first, so a not-yet-
 * created op isn't mistaken for an instant success. A timeout is the safety net.
 */
function awaitSettlement(
  lockIds: string[],
  action: string,
  busyRef: typeof unlocking,
  noun: string,
  doneMsg: string,
  timeoutMsg: string,
): void {
  const remaining = new Set(lockIds);
  const prev = new Map<string, string | undefined>();
  const failures: string[] = [];
  // eslint-disable-next-line prefer-const -- assigned below; the watch closes over it first
  let timer: ReturnType<typeof setTimeout>;

  const opState = (id: string) =>
    data.lockStateById(id)?.ops?.find((o) => o.action === action)?.state;

  const finish = (timedOut: boolean) => {
    clearTimeout(timer);
    stop();
    busyRef.value = false;
    if (failures.length) {
      $q.notify({
        type: 'negative',
        message: `Some ${noun}s failed`,
        caption: failures.join('; '),
      });
    } else if (timedOut) {
      $q.notify({ type: 'warning', message: timeoutMsg });
    } else {
      $q.notify({ type: 'positive', message: doneMsg });
    }
  };

  const stop = watch(
    () => lockIds.map(opState),
    () => {
      for (const id of [...remaining]) {
        const state = opState(id);
        const was = prev.get(id);
        prev.set(id, state);
        if (state === 'parked') {
          remaining.delete(id);
          const err = data.lockStateById(id)?.ops?.find((o) => o.action === action)?.lastError;
          failures.push(`${lockName(id)}: ${err ?? 'failed'}`);
        } else if (state === 'done' || (was === 'pending' && state === undefined)) {
          remaining.delete(id);
        }
      }
      if (remaining.size === 0) finish(false);
    },
    { deep: true },
  );

  timer = setTimeout(() => finish(true), 30000);
}
</script>

<style scoped lang="scss">
.kp-meta__title {
  font-weight: 600;
  font-size: 13px;
}
.kp-statuschip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  padding: 5px 11px;
  border-radius: 7px;
  white-space: nowrap;
}
.kp-zc__note {
  font-size: 11px;
  color: var(--kp-faint);
  line-height: 1.5;
}
.kp-zc__divider {
  height: 1px;
  background: var(--kp-line-2);
  margin: 16px 0;
}
.kp-set__row {
  gap: 12px;
}
.kp-set__label {
  font-size: 13px;
  font-weight: 600;
  color: var(--kp-ink-2);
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
.kp-btn-unlock {
  border: 1px solid var(--kp-accent-border);
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
  font-size: 12px;
}
.kp-btn-ghost {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12px;
}
</style>
