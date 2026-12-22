<template>
  <div class="kp-card q-pa-md">
    <div class="kp-meta__title">{{ title }}</div>
    <div
      v-for="m in items"
      :key="m.k"
      class="kp-meta__row row items-center justify-between no-wrap"
    >
      <span class="kp-meta__k">{{ m.k }}</span>
      <span
        class="kp-meta__v row items-center justify-end no-wrap"
        :class="{ 'kp-mono': mono }"
        style="gap: 6px"
      >
        {{ m.v }}
        <KpSignalBars v-if="'rssi' in m" :rssi="m.rssi" />
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
import KpSignalBars from '@/components/KpSignalBars.vue';

withDefaults(
  defineProps<{
    title: string;
    items: { k: string; v: string; rssi?: number | null }[];
    mono?: boolean;
  }>(),
  {
    mono: false,
  },
);
</script>

<style scoped lang="scss">
.kp-meta__title {
  font-weight: 600;
  font-size: 13px;
  margin-bottom: 13px;
}
.kp-meta__row {
  padding: 7px 0;
  border-bottom: 1px solid var(--kp-line-3);
  font-size: 12px;
  &:last-child {
    border-bottom: none;
  }
}
.kp-meta__k {
  color: var(--kp-muted);
}
.kp-meta__v {
  color: var(--kp-ink);
  text-align: right;
}
</style>
