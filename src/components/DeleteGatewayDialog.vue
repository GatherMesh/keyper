<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">Delete gateway</div>
          <div class="kp-modal__sub">{{ gateway?.name }}</div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <div class="kp-modal__warn">
          This permanently removes <strong>{{ gateway?.name }}</strong> and cannot be undone.
          <template v-if="lockCount">
            {{ lockCount }} {{ lockCount === 1 ? 'lock' : 'locks' }} currently assigned to this
            gateway will lose connectivity.
          </template>
        </div>

        <div class="row justify-end q-gutter-sm q-mt-lg">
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
            color="negative"
            :loading="busy"
            label="Delete gateway"
            @click="remove"
          />
        </div>
      </div>
    </div>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { deleteGateway } from '@/services/gateways';

const props = defineProps<{ gatewayId: string }>();
const open = defineModel<boolean>({ default: false });
const emit = defineEmits<{ deleted: [] }>();

const $q = useQuasar();
const data = useDataStore();

const busy = ref(false);

const gateway = computed(() => data.gatewayById(props.gatewayId));
const lockCount = computed(() =>
  gateway.value ? data.locksForGateway(gateway.value.name).length : 0,
);

async function remove() {
  if (busy.value) return;
  busy.value = true;
  try {
    await deleteGateway(props.gatewayId);
    $q.notify({ type: 'positive', message: 'Gateway deleted' });
    open.value = false;
    emit('deleted');
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not delete gateway',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped lang="scss">
.kp-modal {
  width: 460px;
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
.kp-modal__warn {
  background: var(--kp-red-soft);
  border: 1px solid var(--kp-red);
  border-radius: 9px;
  padding: 12px 14px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--kp-red);
}
.kp-btn-ghost {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12.5px;
}
</style>
