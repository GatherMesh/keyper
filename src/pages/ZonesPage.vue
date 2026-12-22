<template>
  <div class="kp-zonegrid">
    <div v-for="z in data.zones" :key="z.id" class="kp-card kp-zonecard" @click="open(z.id)">
      <div class="row items-start justify-between no-wrap q-mb-md">
        <span class="kp-zonecard__icon"><q-icon name="grid_view" size="16px" /></span>
        <span class="kp-zonecard__type">{{ z.type }}</span>
      </div>
      <div style="font-weight: 600; font-size: 15px">{{ z.name }}</div>
      <div style="font-size: 12px; color: var(--kp-faint); margin-top: 3px">
        {{ z.lockIds.length }} lock{{ z.lockIds.length > 1 ? 's' : '' }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useRouter } from 'vue-router';
import { useDataStore } from '@/stores/data';

const router = useRouter();
const data = useDataStore();
const open = (id: string) => router.push({ name: 'zone', params: { id } });
</script>

<style scoped lang="scss">
.kp-zonegrid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 14px;
}
.kp-zonecard {
  padding: 18px;
  cursor: pointer;
  &:hover {
    border-color: var(--kp-accent-border);
    background: #fcfbf8;
  }
}
.kp-zonecard__icon {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  background: var(--kp-accent-soft);
  color: var(--kp-accent);
  display: flex;
  align-items: center;
  justify-content: center;
}
.kp-zonecard__type {
  font-size: 10.5px;
  color: #8a7f6b;
  background: var(--kp-tan-soft);
  padding: 3px 9px;
  border-radius: 20px;
}
@media (max-width: 900px) {
  .kp-zonegrid {
    grid-template-columns: repeat(2, 1fr);
  }
}
@media (max-width: 560px) {
  .kp-zonegrid {
    grid-template-columns: 1fr;
  }
}
</style>
