<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">Edit card</div>
          <div class="kp-modal__sub">{{ user?.name }}</div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <div class="kp-modal__section">Card number</div>
        <div class="q-mb-md">
          <label class="kp-flabel">RFID card</label>
          <input
            v-model="card"
            type="text"
            inputmode="numeric"
            class="kp-input kp-mono"
            placeholder="e.g. 1024"
          />
        </div>

        <div v-if="error" class="kp-modal__error">{{ error }}</div>

        <div class="row justify-between items-center q-mt-md">
          <q-btn
            flat
            no-caps
            class="kp-btn-clear"
            label="Clear all cards"
            :loading="clearing"
            :disable="busy || !user?.cardOk"
            @click="clear"
          />
          <div class="row q-gutter-sm">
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
              :loading="saving"
              :disable="busy || !!error || !card.trim()"
              label="Save card"
              @click="save"
            />
          </div>
        </div>
      </div>
    </div>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { setUserCard, clearUserCards } from '@/services/users';

const props = defineProps<{ userId: string }>();
const open = defineModel<boolean>({ default: false });

const $q = useQuasar();
const data = useDataStore();

const card = ref('');
const saving = ref(false);
const clearing = ref(false);
const busy = computed(() => saving.value || clearing.value);

const user = computed(() => data.userById(props.userId));

const error = computed(() => {
  const v = card.value.trim();
  if (!v) return '';
  return /^\d+$/.test(v) ? '' : 'Card number must be a whole number.';
});

// Prefill from the user each time the dialog opens. `immediate` covers the
// first open, since the dialog mounts (v-if) with `open` already true and a
// plain watcher would miss that initial state. Cards are stored as integers,
// so coerce to a string for the text input.
watch(
  open,
  (v) => {
    if (!v) return;
    card.value = user.value?.cardOk ? String(user.value.card) : '';
  },
  { immediate: true },
);

async function save() {
  if (busy.value || error.value || !card.value.trim()) return;
  saving.value = true;
  try {
    await setUserCard(props.userId, Number(card.value.trim()));
    $q.notify({ type: 'positive', message: 'Card updated' });
    open.value = false;
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not update card',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    saving.value = false;
  }
}

async function clear() {
  if (busy.value) return;
  clearing.value = true;
  try {
    await clearUserCards(props.userId);
    $q.notify({ type: 'positive', message: 'All cards cleared' });
    open.value = false;
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not clear cards',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    clearing.value = false;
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
.kp-btn-clear {
  color: #b14a38;
  font-size: 12.5px;
}
</style>
