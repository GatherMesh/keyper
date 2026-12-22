<template>
  <div style="max-width: 760px">
    <!-- Status card -->
    <div class="kp-card overflow-hidden q-mb-md">
      <div
        class="row items-center no-wrap q-pa-lg"
        style="gap: 14px; border-bottom: 1px solid var(--kp-line-2)"
      >
        <span class="kp-sync-hero"><q-icon name="sync" size="18px" /></span>
        <div class="col">
          <div style="font-weight: 600; font-size: 15px">Venue360 booking sync</div>
          <div class="kp-mono" style="font-size: 12px; color: var(--kp-faint)">
            {{ sync.endpoint }}
          </div>
        </div>
        <span class="kp-sync-status row inline items-center no-wrap">
          <span class="kp-dot" style="background: var(--kp-green)" />{{ sync.status }}
        </span>
      </div>
      <div class="kp-sync-stats">
        <div class="kp-sync-stat">
          <div class="kp-sync-stat__label">Last pull</div>
          <div class="kp-sync-stat__val">{{ sync.lastPull }}</div>
        </div>
        <div class="kp-sync-stat">
          <div class="kp-sync-stat__label">Next pull</div>
          <div class="kp-sync-stat__val" style="color: var(--kp-accent)">{{ sync.nextPull }}</div>
        </div>
        <div class="kp-sync-stat" style="border-right: none">
          <div class="kp-sync-stat__label">Records synced</div>
          <div class="kp-sync-stat__val">{{ sync.records }}</div>
        </div>
      </div>
      <div
        class="row items-center no-wrap q-pa-md"
        style="gap: 14px; background: var(--kp-surface-2)"
      >
        <div style="font-size: 12px; color: var(--kp-ink-2)">
          Last run:
          <span style="color: var(--kp-green); font-weight: 500">{{ sync.added }} added</span>,
          <span style="color: var(--kp-blue); font-weight: 500">{{ sync.updated }} updated</span>
        </div>
        <div class="col" />
        <q-btn unelevated no-caps class="kp-btn-soft" icon="sync" label="Sync now" />
      </div>
    </div>

    <!-- Configuration -->
    <div class="kp-card q-pa-lg">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 16px">Configuration</div>
      <div class="column q-gutter-md">
        <div>
          <label class="kp-flabel">Venue360 API key</label>
          <div class="row q-gutter-sm no-wrap">
            <input v-model="apiKey" class="kp-input kp-mono col" placeholder="v360_live_…" />
          </div>
        </div>
        <div class="row q-col-gutter-md">
          <div class="col">
            <label class="kp-flabel">Sync frequency</label>
            <q-select v-model="frequency" :options="freqOpts" dense outlined options-dense />
          </div>
          <div class="col">
            <label class="kp-flabel">API endpoint</label>
            <input
              v-model="endpoint"
              class="kp-input kp-mono"
              placeholder="https://api.example.invalid/v2"
            />
          </div>
        </div>

        <div v-for="t in toggles" :key="t.label" class="kp-togglerow row items-center no-wrap">
          <q-toggle v-model="t.on" color="primary" />
          <div class="col">
            <div style="font-size: 12.5px; font-weight: 500">{{ t.label }}</div>
            <div style="font-size: 11px; color: var(--kp-faint)">{{ t.sub }}</div>
          </div>
        </div>

        <div class="row q-gutter-sm q-pt-xs">
          <q-btn
            unelevated
            no-caps
            color="primary"
            label="Save configuration"
            :loading="saving"
            @click="save"
          />
          <q-btn unelevated no-caps class="kp-btn-plain" label="Test connection" />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { sync as syncDefaults } from '@/data/access-control';
import { updateSyncConfig } from '@/services/sync';

const $q = useQuasar();
const { syncConfig } = storeToRefs(useDataStore());

// Layer the stored config over the seed defaults, so display fields stay
// populated even before the doc streams in or if it only holds a partial patch.
const sync = computed(() => ({ ...syncDefaults, ...syncConfig.value }));

// Editable form state, seeded from the config and refreshed when it streams in.
const frequency = ref(sync.value.frequency);
const endpoint = ref(sync.value.endpoint);
const apiKey = ref(sync.value.key);
watch(sync, (s) => {
  frequency.value = s.frequency;
  endpoint.value = s.endpoint;
  apiKey.value = s.key;
});

const freqOpts = ['Every 15 minutes', 'Every 30 minutes', 'Hourly', 'Every 6 hours', 'Daily'];

const saving = ref(false);
async function save() {
  saving.value = true;
  try {
    await updateSyncConfig({
      ...sync.value,
      frequency: frequency.value,
      endpoint: endpoint.value,
      key: apiKey.value,
    });
    $q.notify({ type: 'positive', message: 'Sync configuration saved' });
  } catch {
    $q.notify({ type: 'negative', message: 'Could not save configuration' });
  } finally {
    saving.value = false;
  }
}

const toggles = ref([
  {
    label: 'Auto-provision credentials',
    sub: 'Generate codes & assign cards automatically when a booking syncs',
    on: true,
  },
]);
</script>

<style scoped lang="scss">
.kp-sync-hero {
  width: 42px;
  height: 42px;
  border-radius: 10px;
  background: var(--kp-sidebar);
  color: var(--kp-accent-mint);
  display: flex;
  align-items: center;
  justify-content: center;
}
.kp-sync-status {
  font-size: 12px;
  color: var(--kp-green);
  background: var(--kp-green-soft);
  padding: 6px 12px;
  border-radius: 8px;
  gap: 6px;
}
.kp-sync-stats {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  border-bottom: 1px solid var(--kp-line-2);
}
.kp-sync-stat {
  padding: 16px 20px;
  border-right: 1px solid var(--kp-line-2);
}
.kp-sync-stat__label {
  font-size: 11px;
  color: var(--kp-muted);
  margin-bottom: 6px;
}
.kp-sync-stat__val {
  font-size: 13px;
  font-weight: 500;
}
.kp-flabel {
  display: block;
  font-size: 11.5px;
  color: var(--kp-muted);
  margin-bottom: 6px;
}
.kp-input {
  width: 100%;
  padding: 9px 12px;
  border: 1px solid var(--kp-line);
  border-radius: 8px;
  font-size: 12px;
  background: var(--kp-surface);
  color: var(--kp-ink);
  outline: none;
  transition:
    border-color 0.15s,
    box-shadow 0.15s;
}
.kp-input:focus {
  border-color: var(--kp-accent);
  box-shadow: 0 0 0 3px var(--kp-accent-border);
}
.kp-input::placeholder {
  color: var(--kp-muted);
}
.kp-togglerow {
  gap: 12px;
  padding: 9px 15px;
  background: var(--kp-surface-2);
  border: 1px solid var(--kp-line-2);
  border-radius: 9px;
}
.kp-btn-soft {
  border: 1px solid var(--kp-accent-border);
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
  font-size: 12px;
}
.kp-btn-plain {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12px;
}
@media (max-width: 640px) {
  .kp-sync-stats {
    grid-template-columns: 1fr;
  }
}
</style>
