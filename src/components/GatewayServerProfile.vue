<template>
  <div class="kp-card q-pa-md">
    <div class="kp-meta__title">Server connection</div>
    <div v-if="!gateway.serverProfile" class="text-caption">
      Update the gateway firmware to enable server profiles. Wait for its next check-in after
      updating.
    </div>
    <template v-else>
      <div>
        Last reported · {{ gateway.serverProfile === 'firebase' ? 'Firebase' : 'Standalone' }}
      </div>
      <div v-if="gateway.standaloneBase" class="text-caption text-break">
        Saved server · {{ gateway.standaloneBase }}
      </div>
      <div v-if="notice" class="text-caption q-mt-sm" role="status">{{ notice }}</div>
      <div v-if="gateway.meshMode !== 'wifi'" class="text-caption q-mt-sm">
        Use direct WiFi before switching servers.
      </div>
      <template v-else-if="gateway.serverProfile === 'firebase'">
        <div class="row q-gutter-sm q-mt-xs">
          <q-btn
            outline
            no-caps
            size="sm"
            :disable="busy"
            @click="open"
            :label="gateway.standaloneBase ? 'Edit server' : 'Add standalone server'"
          />
          <q-btn
            v-if="gateway.standaloneBase"
            unelevated
            color="primary"
            no-caps
            size="sm"
            label="Switch server"
            :disable="busy"
            @click="confirmSwitch"
          />
        </div>
      </template>
      <div v-else class="text-caption q-mt-sm">
        Hold BOOT for 2–4 seconds on the gateway to return to Firebase.
      </div>
    </template>

    <q-dialog
      v-model="editing"
      @hide="
        key = '';
        ca = '';
      "
    >
      <q-card style="width: 460px; max-width: 92vw">
        <q-form @submit="submit('test')">
          <q-card-section class="q-gutter-y-md">
            <div class="text-h6">Standalone server</div>
            <div>
              Use a trusted server and a dedicated key. Firebase holds the new key privately until
              pickup. Delivery expires after five minutes.
            </div>
            <q-select
              v-model="sourceId"
              label="Installed Firebase key"
              outlined
              emit-value
              map-options
              :options="sourceKeys"
              hint="Select the key provisioned on this gateway. Use a unique key per device."
            />
            <q-input
              v-model.trim="base"
              outlined
              label="HTTPS API base"
              placeholder="https://test.example.org/api"
              maxlength="256"
              :rules="[(v: string) => v.startsWith('https://') || 'HTTPS is required']"
            />
            <q-input
              v-model.trim="key"
              outlined
              type="password"
              label="Standalone gateway key"
              autocomplete="new-password"
              maxlength="256"
              required
            />
            <q-input
              v-model.trim="ca"
              type="textarea"
              outlined
              autogrow
              label="Private CA certificate (optional)"
              maxlength="3072"
              hint="Paste one PEM certificate. Leave blank for public roots."
            />
            <div class="text-caption">
              The gateway will verify both API routes and save the profile. It will stay on
              Firebase.
            </div>
          </q-card-section>
          <q-card-actions align="right">
            <q-btn flat no-caps label="Cancel" v-close-popup />
            <q-btn
              unelevated
              color="primary"
              no-caps
              type="submit"
              label="Test and save"
              :loading="sending"
              :disable="!key || !base || !sourceId || busy"
            />
          </q-card-actions>
        </q-form>
      </q-card>
    </q-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useTimestamp } from '@vueuse/core';
import { useQuasar } from 'quasar';
import { httpsCallable } from 'firebase/functions';
import { functions, orgId } from '@/services/firebase';
import { useDataStore } from '@/stores/data';
import type { Gateway } from '@/data/access-control';

const props = defineProps<{ gateway: Gateway }>();
const $q = useQuasar();
const setGatewayServer = httpsCallable(functions, 'setGatewayServer');
const editing = ref(false);
const sending = ref(false);
const base = ref('');
const data = useDataStore();
const sourceId = ref<string | null>(null);
const sourceKeys = computed(() =>
  data.apiKeys.map((k) => ({
    label: k.name + ' (' + k.prefix + '…)',
    value: k.id,
  })),
);
const key = ref('');
const ca = ref('');
const now = useTimestamp({ interval: 1000 });
const pending = computed(() => {
  const request = props.gateway.profileRequest;
  return (
    request &&
    ['queued', 'checking'].includes(request.status) &&
    request.expiresAt.toMillis() > now.value
  );
});
const busy = computed(
  () =>
    sending.value ||
    pending.value ||
    props.gateway.status === 'offline' ||
    !props.gateway.profileKeyId ||
    props.gateway.profileRequest?.status === 'switching',
);
const notice = computed(() => {
  const request = props.gateway.profileRequest;
  if (!request) return '';
  if (request.status === 'switching')
    return 'Switch accepted. Check the new server for the next heartbeat. Hold BOOT for 2–4 seconds to return to Firebase.';
  if (request.status === 'failed')
    return 'Check failed. Verify the URL, key, certificate and API support. The active server is unchanged.';
  if (request.status === 'saved') return 'Connection verified. Ready to switch.';
  if (!pending.value) return 'No confirmation received. Check the gateway before retrying.';
  return request.status === 'checking' ? 'Testing the connection…' : 'Waiting for the gateway…';
});
function open() {
  sourceId.value = props.gateway.mqttApiKeyId ?? null;
  base.value = props.gateway.standaloneBase ?? '';
  editing.value = true;
}
function confirmSwitch() {
  const target = props.gateway.standaloneBase;
  if (!target) return;
  $q.dialog({
    title: 'Switch this gateway?',
    message: `The gateway will check ${target}, restart and stop polling Firebase. Verify that the new server owns these locks. This does not transfer lock data.`,
    cancel: true,
    ok: { label: 'Switch server', noCaps: true },
  }).onOk(() => void submit('switch', target));
}
async function submit(action: 'test' | 'switch', target = base.value) {
  const g = props.gateway;
  if (busy.value || !g.profileKeyId) return;
  sending.value = true;
  try {
    await setGatewayServer({
      orgId,
      gatewayId: g.id,
      keyId: action === 'test' ? sourceId.value : g.profileKeyId,
      action,
      base: target.replace(/\/+$/, ''),
      ...(action === 'test' ? { key: key.value, ca: ca.value.replace(/\r\n/g, '\n') } : {}),
    });
    editing.value = false;
    $q.notify({ type: 'positive', message: 'Server request queued for the next check-in.' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: e instanceof Error ? e.message : 'Server request failed.',
    });
  } finally {
    sending.value = false;
  }
}
</script>
