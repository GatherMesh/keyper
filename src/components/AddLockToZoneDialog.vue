<template>
  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">Add lock to zone</div>
          <div class="kp-modal__sub">to {{ zone?.name }}</div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-lg">
        <div class="kp-search row items-center no-wrap q-mb-md">
          <q-icon name="search" size="16px" style="color: var(--kp-faint)" />
          <input
            v-model="query"
            class="kp-search__input col"
            placeholder="Search locks by name or MAC…"
          />
        </div>

        <div v-if="available.length" class="kp-locklist">
          <div
            v-for="l in available"
            :key="l.id"
            class="kp-lockrow row items-center no-wrap"
            :class="{ 'kp-lockrow--on': selected.includes(l.id) }"
            @click="toggle(l.id)"
          >
            <span
              class="kp-lockrow__box"
              :class="{ 'kp-lockrow__box--on': selected.includes(l.id) }"
            >
              <q-icon v-if="selected.includes(l.id)" name="check" size="13px" />
            </span>
            <span class="kp-lockicon"><q-icon name="lock" size="13px" /></span>
            <div class="col" style="min-width: 0">
              <div class="kp-lockrow__name">{{ l.name }}</div>
              <div class="kp-mono kp-lockrow__sub">{{ l.mac }} · {{ l.gateway }}</div>
            </div>
            <KpStatusInline :status="l.status" />
          </div>
        </div>
        <div v-else class="kp-locklist-empty">
          {{ query ? 'No matching locks.' : 'Every lock is already in this zone.' }}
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
            :disable="!selected.length"
            :label="
              selected.length
                ? `Add ${selected.length} lock${selected.length > 1 ? 's' : ''}`
                : 'Add locks'
            "
            @click="add"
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
import { addLocksToZone } from '@/services/zones';
import KpStatusInline from '@/components/KpStatusInline.vue';

const props = defineProps<{ zoneId: string }>();
const open = defineModel<boolean>({ default: false });

const $q = useQuasar();
const data = useDataStore();

const query = ref('');
const selected = ref<string[]>([]);
const busy = ref(false);

const zone = computed(() => data.zoneById(props.zoneId));

// Locks not already required by this zone, filtered by the search query.
const available = computed(() => {
  const inZone = new Set(zone.value?.lockIds ?? []);
  const q = query.value.trim().toLowerCase();
  return data.locks.filter(
    (l) =>
      !inZone.has(l.id) &&
      !l.static &&
      (!q || l.name.toLowerCase().includes(q) || l.mac.toLowerCase().includes(q)),
  );
});

// Reset selection/search whenever the dialog opens.
watch(open, (v) => {
  if (v) {
    selected.value = [];
    query.value = '';
  }
});

function toggle(id: string) {
  const i = selected.value.indexOf(id);
  if (i === -1) selected.value.push(id);
  else selected.value.splice(i, 1);
}

async function add() {
  if (!selected.value.length || busy.value) return;
  busy.value = true;
  try {
    const n = selected.value.length;
    await addLocksToZone(props.zoneId, selected.value);
    $q.notify({
      type: 'positive',
      message: `Added ${n} lock${n > 1 ? 's' : ''} to ${zone.value?.name ?? 'zone'}`,
    });
    open.value = false;
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not add lock',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    busy.value = false;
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
.kp-search {
  gap: 8px;
  background: #fff;
  border: 1px solid var(--kp-line);
  border-radius: 8px;
  padding: 8px 11px;
}
.kp-search__input {
  border: none;
  outline: none;
  background: transparent;
  font-family: 'IBM Plex Sans', sans-serif;
  font-size: 12.5px;
  color: var(--kp-ink);
  min-width: 0;
}
.kp-locklist {
  display: flex;
  flex-direction: column;
  flex-wrap: nowrap;
  gap: 6px;
  max-height: 320px;
  overflow-y: auto;
}
.kp-lockrow {
  gap: 11px;
  padding: 10px 13px;
  background: var(--kp-surface-2);
  border: 1px solid var(--kp-line-2);
  border-radius: 9px;
  cursor: pointer;
}
.kp-lockrow--on {
  background: #f3faf8;
  border-color: var(--kp-accent-border);
}
.kp-lockrow__box {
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
.kp-lockrow__box--on {
  background: var(--kp-accent);
  border-color: var(--kp-accent);
}
.kp-lockicon {
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 7px;
  background: #f0ebe1;
  color: #8a7f6b;
  display: flex;
  align-items: center;
  justify-content: center;
}
.kp-lockrow__name {
  font-size: 12.5px;
  font-weight: 500;
}
.kp-lockrow__sub {
  font-size: 10.5px;
  color: var(--kp-faint);
}
.kp-locklist-empty {
  padding: 28px;
  text-align: center;
  font-size: 12.5px;
  color: var(--kp-faint);
}
.kp-btn-ghost {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12.5px;
}
</style>
