<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">Rename lock</div>
          <div class="kp-modal__sub kp-mono">{{ lock?.mac }}</div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <div class="kp-modal__section">Details</div>
        <div class="q-mb-md">
          <label class="kp-flabel">Friendly name</label>
          <input
            v-model="name"
            type="text"
            class="kp-input"
            placeholder="Main Hall — North Door"
            @keyup.enter="save"
          />
          <div class="kp-flhint">Shown across the UI. The lock is still identified by its MAC.</div>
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
            label="Save name"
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
import { updateLock } from '@/services/locks';

const props = defineProps<{ lockId: string }>();
const open = defineModel<boolean>({ default: false });

const $q = useQuasar();
const data = useDataStore();

const name = ref('');
const busy = ref(false);

const lock = computed(() => data.lockById(props.lockId));

const complete = computed(() => !!name.value.trim());

// Prefill from the lock each time the dialog opens. `immediate` covers the first
// open, since the dialog mounts (v-if) with `open` already true and a plain
// watcher would miss that initial state.
watch(
  open,
  (v) => {
    if (!v) return;
    name.value = lock.value?.name ?? '';
  },
  { immediate: true },
);

async function save() {
  if (!complete.value || busy.value) return;
  busy.value = true;
  try {
    await updateLock(props.lockId, { name: name.value.trim() });
    $q.notify({ type: 'positive', message: 'Lock renamed' });
    open.value = false;
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not rename lock',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped lang="scss">
.kp-modal {
  width: 440px;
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
.kp-flabel {
  display: block;
  font-size: 11px;
  color: var(--kp-muted);
  margin-bottom: 6px;
}
.kp-flhint {
  font-size: 10.5px;
  color: var(--kp-faint);
  margin-top: 6px;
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
.kp-btn-ghost {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12.5px;
}
</style>
