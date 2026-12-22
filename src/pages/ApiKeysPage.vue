<template>
  <div style="max-width: 760px">
    <div class="kp-card overflow-hidden q-mb-md">
      <div class="kp-section-head">
        <div>API keys</div>
        <q-btn
          unelevated
          no-caps
          dense
          class="kp-btn-soft"
          label="+ Generate key"
          @click="startCreate"
        />
      </div>

      <!-- Inline create row -->
      <div v-if="creating" class="kp-apikey-create row items-center no-wrap">
        <input
          ref="nameInput"
          v-model="name"
          class="kp-apikey-input col"
          placeholder="Key name (e.g. Booking sync)"
          :disabled="busy"
          @keyup.enter="generate"
          @keyup.esc="cancelCreate"
        />
        <q-btn
          flat
          no-caps
          dense
          class="kp-btn-ghost"
          label="Cancel"
          :disable="busy"
          @click="cancelCreate"
        />
        <q-btn
          unelevated
          no-caps
          dense
          color="primary"
          label="Generate"
          :loading="busy"
          @click="generate"
        />
      </div>

      <!-- One-time reveal of a freshly minted key -->
      <div v-if="revealed" class="kp-apikey-reveal">
        <div class="kp-apikey-reveal__title">
          Key created — copy it now. You won't be able to see it again.
        </div>
        <div class="kp-apikey-reveal__row row items-center no-wrap">
          <code class="kp-mono col" style="min-width: 0; overflow-wrap: anywhere">{{
            revealed.key
          }}</code>
          <q-btn
            unelevated
            no-caps
            dense
            class="kp-btn-soft"
            icon="content_copy"
            label="Copy"
            @click="copy(revealed.key)"
          />
          <q-btn flat dense round icon="close" size="sm" @click="revealed = null" />
        </div>
      </div>

      <div class="kp-tablescroll">
        <div class="kp-apikey-tbl kp-apikey-tbl--head">
          <div>Name</div>
          <div>Key</div>
          <div>Created</div>
          <div class="text-right">Actions</div>
        </div>

        <div v-if="!data.apiKeys.length" class="kp-apikey-empty">
          No API keys yet. Generate one to grant programmatic access.
        </div>

        <div v-for="k in data.apiKeys" :key="k.id" class="kp-apikey-tbl">
          <div class="text-weight-medium">{{ k.name }}</div>
          <div class="kp-mono" style="font-size: 12px; color: var(--kp-muted)">
            {{ k.prefix }}{{ '•'.repeat(8) }}
          </div>
          <div style="font-size: 12px; color: var(--kp-muted)">{{ k.created }}</div>
          <div class="text-right">
            <q-btn
              flat
              dense
              round
              icon="delete_outline"
              size="sm"
              color="negative"
              @click="confirmDelete(k)"
            />
          </div>
        </div>
      </div>
    </div>

    <div class="kp-card q-pa-lg">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 6px">Using API keys</div>
      <div style="font-size: 12px; color: var(--kp-muted); line-height: 1.6">
        Pass your key in the <code class="kp-mono">Authorization: Bearer &lt;key&gt;</code> header to
        authenticate requests. Keys are shown in full only once, at creation — store them securely.
        Deleting a key revokes it immediately and any integration using it will stop working.
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { createApiKey, deleteApiKey } from '@/services/api-keys';
import type { ApiKey } from '@/data/access-control';

const $q = useQuasar();
const data = useDataStore();

const creating = ref(false);
const busy = ref(false);
const name = ref('');
const revealed = ref<ApiKey | null>(null);
const nameInput = ref<HTMLInputElement | null>(null);

function startCreate() {
  creating.value = true;
  name.value = '';
  void nextTick(() => nameInput.value?.focus());
}

function cancelCreate() {
  creating.value = false;
  name.value = '';
}

async function generate() {
  if (busy.value) return;
  busy.value = true;
  try {
    revealed.value = await createApiKey(name.value);
    creating.value = false;
    name.value = '';
    $q.notify({ type: 'positive', message: 'API key created' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not create API key',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    busy.value = false;
  }
}

async function copy(key: string) {
  try {
    await navigator.clipboard.writeText(key);
    $q.notify({ type: 'positive', message: 'Key copied to clipboard' });
  } catch {
    $q.notify({ type: 'negative', message: 'Could not copy key' });
  }
}

function confirmDelete(k: ApiKey) {
  $q.dialog({
    title: 'Delete API key',
    message: `Permanently revoke “${k.name}”? Any integration using it will stop working.`,
    cancel: true,
    ok: { label: 'Delete', color: 'negative', unelevated: true, noCaps: true },
  }).onOk(() => {
    void remove(k);
  });
}

async function remove(k: ApiKey) {
  try {
    await deleteApiKey(k.id);
    if (revealed.value?.id === k.id) revealed.value = null;
    $q.notify({ type: 'positive', message: 'API key deleted' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not delete API key',
      caption: e instanceof Error ? e.message : String(e),
    });
  }
}
</script>

<style scoped lang="scss">
.kp-apikey-tbl {
  display: grid;
  grid-template-columns: 1.4fr 1.6fr 1fr 0.6fr;
  padding: 12px 18px;
  align-items: center;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-apikey-tbl--head {
  background: var(--kp-surface-2);
  border-bottom: 1px solid var(--kp-line-2);
  padding: 9px 18px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--kp-muted);
  text-transform: uppercase;
}
.kp-apikey-empty {
  padding: 22px 18px;
  font-size: 12.5px;
  color: var(--kp-faint);
  text-align: center;
  border-bottom: 1px solid var(--kp-line-3);
}
.kp-apikey-create {
  gap: 8px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--kp-line-2);
  background: var(--kp-surface-2);
}
.kp-apikey-input {
  border: 1px solid var(--kp-line);
  border-radius: 8px;
  padding: 7px 11px;
  font-family: 'IBM Plex Sans', sans-serif;
  font-size: 12.5px;
  color: var(--kp-ink);
  background: #fff;
  outline: none;
  min-width: 0;
  &:focus {
    border-color: var(--kp-accent);
  }
}
.kp-apikey-reveal {
  padding: 14px 18px;
  border-bottom: 1px solid var(--kp-line-2);
  background: var(--kp-accent-soft);
}
.kp-apikey-reveal__title {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--kp-accent-deep);
  margin-bottom: 8px;
}
.kp-apikey-reveal__row {
  gap: 8px;
  code {
    background: #fff;
    border: 1px solid var(--kp-accent-border);
    border-radius: 7px;
    padding: 8px 11px;
    font-size: 12px;
    color: var(--kp-ink);
    overflow-x: auto;
    white-space: nowrap;
  }
}
.kp-btn-soft {
  border: 1px solid var(--kp-accent-border);
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
  font-size: 11.5px;
}
.kp-btn-ghost {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12.5px;
}
@media (max-width: 640px) {
  .kp-tablescroll {
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
  }
  .kp-apikey-tbl {
    min-width: 520px;
  }
}
</style>
