<template>
  <div class="row items-center justify-between q-mb-sm">
    <div class="kp-modal__section q-mb-none">{{ label }}</div>
    <div class="row items-center" style="gap: 10px">
      <span class="kp-link" @click="toggleAll">{{ allSelected ? 'Clear all' : 'Select all' }}</span>
      <span class="kp-modal__count">{{ model.length }} of {{ locks.length }}</span>
    </div>
  </div>

  <!-- Zones first: one click applies to every lock the zone requires. -->
  <div v-if="zones.length" class="kp-zonechips q-mb-sm">
    <span
      v-for="z in zones"
      :key="z.id"
      class="kp-zonechip"
      :class="{ 'kp-zonechip--on': z.on, 'kp-zonechip--some': !z.on && z.picked }"
      @click="toggleZone(z)"
    >
      <q-icon name="grid_view" size="12px" />
      {{ z.name }}
      <span class="kp-zonechip__n">{{ z.ids.length }}</span>
    </span>
  </div>
  <div v-if="zoneIds.length" class="kp-zonenote q-mb-sm">
    Follows {{ zoneIds.length === 1 ? 'this zone' : 'these zones' }} — locks added to
    {{ zoneIds.length === 1 ? 'it' : 'them' }} later inherit this automatically.
  </div>

  <div class="column q-gutter-xs q-mb-md">
    <div
      v-for="l in locks"
      :key="l.id"
      class="kp-zonerow row items-center no-wrap"
      :class="{ 'kp-zonerow--on': model.includes(l.id) }"
      @click="toggleLock(l.id)"
    >
      <span class="kp-zonerow__box" :class="{ 'kp-zonerow__box--on': model.includes(l.id) }">
        <q-icon v-if="model.includes(l.id)" name="check" size="13px" />
      </span>
      <div class="col">
        <div class="kp-zonerow__name">{{ l.name }}</div>
      </div>
      <span class="kp-zonerow__type">{{ l.static ? 'Static' : l.zone }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useDataStore } from '@/stores/data';
import type { Lock } from '@/data/access-control';

// Lock chooser shared by every "apply to locks" dialog. Picking a zone selects
// every lock it requires AND records the zone itself, so a lock added to that
// zone later inherits the credential (see provisionLockForZone). Untick any of
// a zone's locks and the zone is dropped — the selection is no longer the zone.
// Dialogs that don't persist zones (passage schedules, enrolment) just leave
// `zones` unbound and get the chips as a bulk-select shortcut.
const model = defineModel<string[]>({ required: true });
const zoneIds = defineModel<string[]>('zones', { default: () => [] });
const props = withDefaults(defineProps<{ locks: Lock[]; label?: string }>(), {
  label: 'Apply to locks',
});

const data = useDataStore();

/** Zones narrowed to the locks that are actually pickable here. */
const zones = computed(() =>
  data.zones
    .map((z) => ({
      id: z.id,
      name: z.name,
      ids: z.lockIds.filter((id) => props.locks.some((l) => l.id === id)),
      on: zoneIds.value.includes(z.id),
    }))
    .filter((z) => z.ids.length)
    .map((z) => ({ ...z, picked: z.ids.every((id) => model.value.includes(id)) })),
);

function set(ids: string[], on: boolean) {
  const s = new Set(model.value);
  ids.forEach((id) => (on ? s.add(id) : s.delete(id)));
  model.value = [...s];
}

function toggleLock(id: string) {
  const on = !model.value.includes(id);
  set([id], on);
  // A hand-unticked lock breaks the zone that contained it.
  if (!on) zoneIds.value = zoneIds.value.filter((zid) => !zoneLockIds(zid).includes(id));
}

function zoneLockIds(zoneId: string): string[] {
  return data.zones.find((z) => z.id === zoneId)?.lockIds ?? [];
}

function toggleZone(z: { id: string; ids: string[]; on: boolean }) {
  set(z.ids, !z.on);
  zoneIds.value = z.on ? zoneIds.value.filter((id) => id !== z.id) : [...zoneIds.value, z.id];
}

const allSelected = computed(
  () => props.locks.length > 0 && model.value.length === props.locks.length,
);
function toggleAll() {
  const on = !allSelected.value;
  model.value = on ? props.locks.map((l) => l.id) : [];
  zoneIds.value = on ? zones.value.map((z) => z.id) : [];
}
</script>

<style scoped lang="scss">
.kp-modal__section {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--kp-muted);
  text-transform: uppercase;
  margin-bottom: 10px;
}
.kp-modal__count {
  font-size: 11px;
  color: var(--kp-faint);
}
.kp-zonenote {
  font-size: 11px;
  color: var(--kp-muted);
}
.kp-zonechips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.kp-zonechip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 20px;
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 11.5px;
  cursor: pointer;
  user-select: none;
}
.kp-zonechip--on {
  background: var(--kp-accent);
  border-color: var(--kp-accent);
  color: #fff;
}
.kp-zonechip--some {
  background: #f3faf8;
  border-color: var(--kp-accent-border);
  color: var(--kp-accent);
}
.kp-zonechip__n {
  font-size: 10px;
  opacity: 0.7;
}
.kp-zonerow {
  gap: 11px;
  padding: 10px 13px;
  background: var(--kp-surface-2);
  border: 1px solid var(--kp-line-2);
  border-radius: 9px;
  cursor: pointer;
}
.kp-zonerow--on {
  background: #f3faf8;
  border-color: var(--kp-accent-border);
}
.kp-zonerow__box {
  width: 18px;
  height: 18px;
  flex: none;
  border-radius: 5px;
  border: 1.5px solid var(--kp-track);
  background: #fff;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
}
.kp-zonerow__box--on {
  background: var(--kp-accent);
  border-color: var(--kp-accent);
}
.kp-zonerow__name {
  font-size: 12.5px;
  font-weight: 500;
}
.kp-zonerow__type {
  font-size: 10.5px;
  color: #8a7f6b;
  background: var(--kp-tan-soft);
  padding: 2px 8px;
  border-radius: 20px;
}
</style>
