<template>
  <span
    class="row inline items-center no-wrap"
    :style="{ color: badge.color, fontSize: '11px', gap: '5px' }"
  >
    <span class="kp-dot" :style="{ background: badge.dot, width: dotSize, height: dotSize }" />
    {{ badge.label }}
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { statusOf } from '@/utils/format';
import type { LockStatus } from '@/data/access-control';

const props = withDefaults(defineProps<{ status: LockStatus; dotSize?: string }>(), {
  dotSize: '7px',
});
const badge = computed(() => statusOf(props.status));
</script>
