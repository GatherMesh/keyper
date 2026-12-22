<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">Stress test</div>
          <div class="kp-modal__sub kp-mono">{{ lock?.mac }}</div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <div class="kp-modal__section">Add test credentials</div>
        <div class="row q-gutter-sm no-wrap">
          <div class="col">
            <label class="kp-flabel">Type</label>
            <select v-model="kind" class="kp-input" :disabled="busy">
              <option value="passcode">Codes</option>
              <option value="ic_card">Cards</option>
            </select>
          </div>
          <div class="col">
            <label class="kp-flabel">How many</label>
            <input
              v-model.number="count"
              type="number"
              min="1"
              max="200"
              class="kp-input"
              :disabled="busy"
            />
          </div>
        </div>
        <div class="kp-set__note q-mt-sm">
          Randomly generated {{ kind === 'passcode' ? '6-digit codes' : 'card UIDs' }}, queued as
          ordinary ops — watch them land in Pending operations.
        </div>
        <q-btn
          unelevated
          no-caps
          color="primary"
          class="full-width q-mt-md"
          icon="speed"
          :label="`Add ${clampedCount} test ${kind === 'passcode' ? 'code' : 'card'}${clampedCount > 1 ? 's' : ''}`"
          :loading="adding"
          :disable="busy"
          @click="add"
        />

        <div class="kp-modal__section q-mt-lg">Cleanup</div>
        <div class="kp-set__note">
          {{ stressCodes }} test code{{ stressCodes === 1 ? '' : 's' }} · {{ stressCards }} test
          card{{ stressCards === 1 ? '' : 's' }} in intent, {{ pendingStressOps }} op{{
            pendingStressOps === 1 ? '' : 's'
          }}
          still queued. Deleting removes them from the lock and drops any op that hasn’t run yet.
        </div>
        <q-btn
          unelevated
          no-caps
          color="negative"
          class="full-width q-mt-md"
          icon="delete_sweep"
          label="Delete all test credentials"
          :loading="clearing"
          :disable="busy || stressCodes + stressCards === 0"
          @click="clearAll"
        />
      </div>
    </div>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import {
  provisionStressCredentials,
  clearStressCredentials,
  isStressCredId,
} from '@/services/provisioning';

const props = defineProps<{ lockId: string }>();
const open = defineModel<boolean>({ default: false });

const $q = useQuasar();
const data = useDataStore();

const lock = computed(() => data.lockById(props.lockId));
const lockState = computed(() => data.lockStateById(props.lockId));

const kind = ref<'passcode' | 'ic_card'>('passcode');
const count = ref(20);
const adding = ref(false);
const clearing = ref(false);
const busy = computed(() => adding.value || clearing.value);

const clampedCount = computed(() => Math.min(200, Math.max(1, Math.floor(count.value) || 1)));

// Live tallies off the streamed lock/lockState docs.
const stressIds = computed(() =>
  Object.keys(lock.value?.desired?.credentials ?? {}).filter(isStressCredId),
);
const stressCodes = computed(() => stressIds.value.filter((id) => id.endsWith(':pin')).length);
const stressCards = computed(() => stressIds.value.filter((id) => id.endsWith(':ic')).length);
const pendingStressOps = computed(
  () =>
    (lockState.value?.ops ?? []).filter((o) => isStressCredId(o.credId) && o.state === 'pending')
      .length,
);

async function add() {
  if (busy.value) return;
  const n = clampedCount.value;
  adding.value = true;
  try {
    await provisionStressCredentials(props.lockId, kind.value, n);
    $q.notify({
      type: 'positive',
      message: `Queued ${n} test ${kind.value === 'passcode' ? 'code' : 'card'}${n > 1 ? 's' : ''}.`,
    });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not queue test credentials',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    adding.value = false;
  }
}

async function clearAll() {
  if (busy.value) return;
  clearing.value = true;
  try {
    const { onLock, queued } = await clearStressCredentials(props.lockId);
    const parts: string[] = [];
    if (onLock) parts.push(`removing ${onLock} from the lock`);
    if (queued) parts.push(`dropped ${queued} unrun op${queued > 1 ? 's' : ''}`);
    $q.notify({
      type: parts.length ? 'positive' : 'info',
      message: parts.length
        ? `Test credentials cleared — ${parts.join(', ')}.`
        : 'No test credentials found.',
    });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not clear test credentials',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    clearing.value = false;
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
.kp-set__note {
  font-size: 11px;
  color: var(--kp-faint);
  line-height: 1.5;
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
</style>
