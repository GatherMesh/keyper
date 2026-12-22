<template>
  <span class="kp-bars" :title="title" aria-hidden="true">
    <span
      v-for="b in 4"
      :key="b"
      class="kp-bars__bar"
      :style="{ height: 3 + b * 2 + 'px', background: b <= level ? color : 'var(--kp-track)' }"
    />
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue';

// A compact four-bar reception icon that sits next to a dBm readout. Bars fill
// (and colour) by signal strength; no/offline signal shows all four muted.
const props = defineProps<{ rssi?: number | null; offline?: boolean }>();

// Valid BLE RSSI is negative; null / 0 / non-negative means "no signal heard".
const level = computed(() => {
  const r = props.rssi;
  if (props.offline || r == null || r >= 0) return 0;
  if (r >= -60) return 4;
  if (r >= -75) return 3;
  if (r >= -90) return 2;
  return 1;
});

const color = computed(
  () =>
    ['var(--kp-track)', 'var(--kp-red)', 'var(--kp-amber)', 'var(--kp-green)', 'var(--kp-green)'][
      level.value
    ]!,
);

const title = computed(() => (level.value ? `Signal ${level.value}/4` : 'No signal'));
</script>

<style scoped lang="scss">
.kp-bars {
  display: inline-flex;
  align-items: flex-end;
  gap: 1.5px;
  height: 12px;
}
.kp-bars__bar {
  width: 3px;
  border-radius: 1px;
}
</style>
