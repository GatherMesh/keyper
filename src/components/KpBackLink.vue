<template>
  <div class="kp-back row inline items-center no-wrap" @click="$emit('click')">
    <q-icon name="arrow_back" size="14px" />
    <span>{{ label }}</span>
  </div>
</template>

<script setup lang="ts">
defineProps<{ label: string }>();
defineEmits<{ click: [] }>();
</script>

<style scoped lang="scss">
.kp-back {
  gap: 6px;
  font-size: 12px;
  color: var(--kp-muted);
  cursor: pointer;
  margin-bottom: 14px;
  &:hover {
    color: var(--kp-accent);
  }
}
</style>
