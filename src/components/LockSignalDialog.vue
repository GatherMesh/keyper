<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">Gateway signal</div>
          <div class="kp-modal__sub">{{ lockName }} · heartbeats in the last hour</div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-md">
        <template v-if="sightings.length">
          <div
            v-for="(s, i) in sightings"
            :key="s.gatewayId"
            class="kp-sig-row row items-center no-wrap"
            @click="goGateway(s.gatewayId)"
          >
            <div class="col">
              <div class="row items-center q-gutter-xs no-wrap">
                <span class="kp-mono text-weight-medium" style="font-size: 12.5px">{{
                  s.name
                }}</span>
                <span
                  v-if="i === 0"
                  class="kp-pill"
                  style="background: var(--kp-green-soft); color: var(--kp-green)"
                  >Best</span
                >
              </div>
              <div style="font-size: 10.5px; color: var(--kp-faint)">
                last heartbeat {{ s.ago }}
              </div>
            </div>
            <KpSignalBars :rssi="s.rssi" />
            <div class="kp-sig-rssi kp-mono">{{ s.rssi }} dBm</div>
          </div>
        </template>
        <div v-else class="kp-sig-empty">No gateway has seen this lock in the last hour.</div>
      </div>
    </div>
  </q-dialog>
</template>

<script setup lang="ts">
import { useRouter } from 'vue-router';
import KpSignalBars from '@/components/KpSignalBars.vue';

/** A gateway heartbeat for this lock, pre-enriched by the parent page. */
export interface SignalSighting {
  gatewayId: string;
  name: string;
  rssi: number;
  /** Relative time of the last heartbeat, e.g. "23s ago". */
  ago: string;
}

defineProps<{ lockName: string; sightings: SignalSighting[] }>();
const open = defineModel<boolean>({ default: false });

const router = useRouter();

function goGateway(id: string) {
  open.value = false;
  void router.push({ name: 'gateway', params: { id } });
}
</script>

<style scoped lang="scss">
.kp-modal {
  width: 420px;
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
.kp-sig-row {
  gap: 12px;
  padding: 11px 10px;
  border-radius: 9px;
  cursor: pointer;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
  &:hover {
    background: var(--kp-surface-2);
  }
}
.kp-sig-rssi {
  font-size: 11.5px;
  color: var(--kp-muted);
  min-width: 56px;
  text-align: right;
}
.kp-sig-empty {
  padding: 18px 12px;
  font-size: 12px;
  color: var(--kp-muted);
  line-height: 1.5;
}
</style>
