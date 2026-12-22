<template>
  <q-dialog v-model="open" persistent transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">
            {{ isCard ? 'Add card at lock' : 'Add fingerprint at lock' }}
          </div>
          <div class="kp-modal__sub">{{ lock.name }} — enrolled on the reader itself</div>
        </div>
        <div v-if="stage !== 'enrolling'" class="kp-modal__close" @click="close">×</div>
      </div>

      <div class="q-pa-lg">
        <!-- Step 1: details -->
        <template v-if="stage === 'form'">
          <div class="q-mb-md">
            <label class="kp-flabel">Name</label>
            <input
              v-model="name"
              class="kp-input"
              :placeholder="isCard ? 'e.g. Cleaner card 1' : 'e.g. Sam — right thumb'"
            />
          </div>

          <div class="kp-modal__section">
            Validity window <span class="kp-optional">optional — blank is permanent</span>
          </div>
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

          <!-- Cards can go onto more locks than the one they're read at; a
               fingerprint physically lives in this lock's reader alone. -->
          <template v-if="isCard">
            <LockPicker v-model="selectedLocks" :locks="adoptableLocks" />
          </template>
          <div v-else class="kp-hint q-mb-md">
            A fingerprint is stored in this lock's reader and can't be copied to other locks. To
            open more doors, enrol the finger at each lock.
          </div>

          <div v-if="error" class="kp-modal__error q-mb-md">{{ error }}</div>

          <div class="row justify-end q-gutter-sm">
            <q-btn unelevated no-caps class="kp-btn-ghost" label="Cancel" @click="close" />
            <q-btn
              unelevated
              no-caps
              color="primary"
              :label="isCard ? 'Start — tap card at lock' : 'Start — press finger'"
              :disable="!canStart"
              @click="enrol"
            />
          </div>
        </template>

        <!-- Step 2: live enrolment at the lock -->
        <template v-else-if="stage === 'enrolling'">
          <div class="kp-enrol column items-center">
            <q-spinner color="primary" size="34px" />
            <div class="kp-enrol__prompt">{{ prompt }}</div>
            <div v-if="!isCard && pressesRequired" class="kp-enrol__progress kp-mono">
              press {{ Math.min(collected + 1, pressesRequired) }} of {{ pressesRequired }}
            </div>
          </div>
        </template>

        <!-- Step 3: saving / syncing -->
        <template v-else-if="stage === 'saving'">
          <div class="kp-enrol column items-center">
            <q-spinner color="primary" size="34px" />
            <div class="kp-enrol__prompt">{{ prompt }}</div>
          </div>
        </template>

        <!-- Done / failed -->
        <template v-else>
          <div class="kp-enrol column items-center">
            <q-icon
              :name="error ? 'error_outline' : 'check_circle'"
              size="34px"
              :style="{ color: error ? 'var(--kp-red)' : 'var(--kp-green)' }"
            />
            <div class="kp-enrol__prompt">{{ error || doneMsg }}</div>
            <q-btn unelevated no-caps color="primary" label="Close" @click="close" />
          </div>
        </template>
      </div>
    </div>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useDataStore } from '@/stores/data';
import LockPicker from '@/components/LockPicker.vue';
import { TTLock } from '@/ttlock-core';
import { CapacitorBleTransport } from '@/services/ttlock-transport';
import { resolveCredentials, toLockData } from '@/services/credentials-cache';
import { createAccessCard, uidToHex } from '@/services/access-cards';
import { createFingerprint } from '@/services/fingerprints';
import { syncNearbyLock } from '@/services/mobile-gateway';
import type { Lock } from '@/data/access-control';

const open = defineModel<boolean>({ default: false });
const props = defineProps<{
  type: 'card' | 'fingerprint';
  /** BLE scan handle for the lock (MAC on Android, opaque UUID on iOS). */
  deviceId: string;
  /** The adopted lock being enrolled at. */
  lock: Lock;
  rssi: number;
}>();

const data = useDataStore();
const isCard = computed(() => props.type === 'card');

type Stage = 'form' | 'enrolling' | 'saving' | 'done';
const stage = ref<Stage>('form');
const prompt = ref('');
const error = ref('');
const doneMsg = ref('');
const name = ref('');
const startDate = ref('');
const startTime = ref('');
const endDate = ref('');
const endTime = ref('');
const selectedLocks = ref<string[]>([]);
const pressesRequired = ref(0);
const collected = ref(0);

const adoptableLocks = computed(() => data.locks.filter((l) => l.adopted !== false && !l.static));

watch(open, (v) => {
  if (!v) return;
  stage.value = 'form';
  error.value = '';
  name.value = '';
  startDate.value = startTime.value = endDate.value = endTime.value = '';
  selectedLocks.value = [props.lock.id];
  pressesRequired.value = 0;
  collected.value = 0;
});

const start = computed(() =>
  startDate.value ? `${startDate.value}T${startTime.value || '00:00'}` : '',
);
const end = computed(() => (endDate.value ? `${endDate.value}T${endTime.value || '00:00'}` : ''));

const canStart = computed(() => {
  if (start.value && end.value && new Date(end.value) <= new Date(start.value)) return false;
  if (isCard.value && !selectedLocks.value.length) return false;
  return true;
});

function close() {
  if (stage.value !== 'enrolling') open.value = false;
}

// After enrolment the reconciler needs a beat to materialise this credential's
// ops; poll the temporary-gateway sync until a job is claimed (or give up and
// leave it pending for the next sync / a real gateway).
async function settle(): Promise<string> {
  const apiKey = data.apiKeys[0]?.key ?? '';
  if (!apiKey) return 'No API key — the lock will sync via a gateway.';
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 1800));
    try {
      const r = await syncNearbyLock(props.deviceId, props.lock.mac, props.rssi, apiKey);
      if (r.opsClaimed > 0) {
        return r.opsFailed ? 'Saved — some ops failed; try Sync ops.' : 'Saved and synced.';
      }
    } catch {
      /* retry */
    }
  }
  return 'Saved — still syncing; it will settle on the next Sync ops or gateway pass.';
}

async function enrol() {
  stage.value = 'enrolling';
  error.value = '';
  prompt.value = 'Connecting to the lock…';

  const ld = toLockData(await resolveCredentials(props.lock.mac));
  const ttl = new TTLock(new CapacitorBleTransport(props.deviceId));
  const win = {
    ...(start.value ? { start: new Date(start.value) } : {}),
    ...(end.value ? { end: new Date(end.value) } : {}),
  };

  try {
    await ttl.connect();

    if (isCard.value) {
      // The lock doubles as the card reader: enrol to learn the UID, then take
      // it straight back off — the card is then created through the normal
      // access-card lifecycle, which provisions every selected lock (this one
      // included) with the right validity window.
      const r = await ttl.addICCard(ld, {}, () => {
        prompt.value = 'Tap the card on the reader now';
      });
      if (!r.success || !r.cardNumber) throw new Error(r.error ?? 'card enrolment failed');
      const uid = Number(r.cardNumber);
      await ttl.deleteICCard(ld, r.cardNumber);
      await ttl.disconnect();

      if (data.accessCards.some((c) => c.uid === uid)) {
        throw new Error(`Card ${uidToHex(uid)} already exists — edit it instead.`);
      }
      stage.value = 'saving';
      prompt.value = 'Saving card and syncing locks…';
      await createAccessCard({
        name: name.value,
        uid,
        start: start.value || null,
        end: end.value || null,
        lockIds: selectedLocks.value,
      });
      doneMsg.value = `Card ${uidToHex(uid)} added. ${await settle()}`;
    } else {
      prompt.value = 'Press the finger on the reader';
      const r = await ttl.addFingerprint(ld, win, (p) => {
        if (p.pressesRequired) {
          pressesRequired.value = p.pressesRequired;
          collected.value = 0;
          prompt.value = 'Press the finger on the reader';
        } else if (p.collected) {
          collected.value = p.collected;
          prompt.value = 'Good — lift and press again';
        }
      });
      if (!r.success || !r.fingerprintNumber) throw new Error(r.error ?? 'enrolment failed');
      await ttl.disconnect();

      stage.value = 'saving';
      prompt.value = 'Saving fingerprint and syncing…';
      await createFingerprint({
        name: name.value,
        value: r.fingerprintNumber,
        lockId: props.lock.id,
        start: start.value || null,
        end: end.value || null,
      });
      doneMsg.value = `Fingerprint enrolled. ${await settle()}`;
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    await ttl.disconnect().catch(() => {});
    stage.value = 'done';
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
.kp-hint {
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
.kp-enrol {
  gap: 14px;
  padding: 18px 0 6px;
}
.kp-enrol__prompt {
  font-size: 13.5px;
  font-weight: 500;
  text-align: center;
}
.kp-enrol__progress {
  font-size: 12px;
  color: var(--kp-muted);
}
</style>
