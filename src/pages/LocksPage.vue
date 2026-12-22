<template>
  <div class="column" style="gap: 18px">
    <!-- ── Adopted: locks whose admin credentials are stored ── -->
    <div>
      <div class="kp-sec-head">Adopted</div>
      <div class="kp-card overflow-hidden">
        <div class="kp-tablescroll">
        <div class="kp-locktbl kp-locktbl--head">
          <div>Lock</div>
          <div class="kp-sm-hide">Gateway</div>
          <div class="text-right kp-sm-hide">Codes</div>
          <div class="text-right kp-sm-hide">Cards</div>
          <div class="text-right kp-sm-hide">Apps</div>
          <div class="text-right">Battery</div>
          <div class="text-right">Status</div>
        </div>
        <div
          v-for="l in adoptedLocks"
          :key="l.id"
          class="kp-locktbl kp-row"
          @click="open(l.id)"
        >
          <div>
            <div class="text-weight-medium">{{ l.name }}</div>
            <div class="kp-mono kp-sub">{{ l.mac }}</div>
          </div>
          <div class="kp-mono kp-sm-hide" style="font-size: 11.5px; color: var(--kp-ink-2)">
            {{ l.gateway }}
          </div>
          <div
            class="text-right kp-mono kp-sm-hide"
            :style="{ color: capacityColor(l.codes, ui.showCapacityWarnings) }"
          >
            {{ l.codes }}<span class="kp-lim">/200</span>
          </div>
          <div
            class="text-right kp-mono kp-sm-hide"
            :style="{ color: capacityColor(l.cards, ui.showCapacityWarnings) }"
          >
            {{ l.cards }}<span class="kp-lim">/200</span>
          </div>
          <div class="text-right kp-mono kp-sm-hide" style="color: var(--kp-ink-2)">{{ l.apps }}</div>
          <div class="text-right kp-mono" :style="{ color: batteryColor(l.battery) }">
            {{ l.battery }}%
          </div>
          <div class="text-right"><KpStatusInline :status="l.status" /></div>
        </div>
        <div v-if="!adoptedLocks.length" class="kp-empty">No adopted locks yet.</div>
        </div>
      </div>
    </div>

    <!-- ── Static: coded padlocks and the like — no electronics, no gateway. Codes
         assigned to one are recorded and broadcast (Slack, /codes), never pushed. ── -->
    <div>
      <div class="kp-sec-head row items-center justify-between">
        <span>Static</span>
        <span class="kp-link" style="text-transform: none" @click="addStatic">+ Add static lock</span>
      </div>
      <div class="kp-card overflow-hidden">
        <div v-for="l in staticLocks" :key="l.id" class="kp-statictbl kp-row" @click="open(l.id)">
          <div>
            <div class="text-weight-medium">{{ l.name }}</div>
            <div class="kp-sub">Coded by hand — no gateway</div>
          </div>
          <div class="text-right kp-mono" style="font-size: 11.5px; color: var(--kp-ink-2)">
            {{ codesOn(l.id) }} code{{ codesOn(l.id) === 1 ? '' : 's' }}
          </div>
        </div>
        <div v-if="!staticLocks.length" class="kp-empty">
          No static locks. Add one for a coded padlock so its code is broadcast with the rest.
        </div>
      </div>
    </div>

    <!-- ── Unadopted: TTLocks seen by a gateway but not yet under management ── -->
    <div v-if="unadoptedLocks.length">
      <div class="kp-sec-head">Unadopted</div>
      <div class="kp-card overflow-hidden">
        <div class="kp-tablescroll">
        <div class="kp-unadopttbl kp-locktbl--head">
          <div>Lock</div>
          <div>Seen by</div>
          <div class="text-right">Action</div>
        </div>
        <div
          v-for="l in unadoptedLocks"
          :key="l.id"
          class="kp-unadopttbl kp-row"
          @click="open(l.id)"
        >
          <div>
            <div class="kp-mono text-weight-medium">{{ l.mac }}</div>
            <div class="kp-sub">Discovered — no admin credentials</div>
          </div>
          <div class="kp-mono" style="font-size: 11.5px; color: var(--kp-ink-2)">
            <template v-if="seenBy(l).length">
              <span
                v-for="(s, i) in seenBy(l)"
                :key="s.name"
                class="row inline items-center no-wrap"
                style="gap: 4px"
              >
                {{ i ? ', ' : '' }}{{ s.name }} ({{ s.rssi }} dBm)<KpSignalBars :rssi="s.rssi" />
              </span>
            </template>
            <span v-else style="color: var(--kp-faint)">—</span>
          </div>
          <div class="text-right">
            <q-btn
              dense
              unelevated
              color="primary"
              size="sm"
              :loading="isAdopting(l)"
              label="Adopt"
              @click.stop="adopt(l)"
            />
          </div>
        </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { capacityColor, batteryColor } from '@/utils/format';
import { useUiStore } from '@/stores/ui';
import { adoptLock, createStaticLock } from '@/services/locks';
import type { Lock } from '@/data/access-control';
import KpStatusInline from '@/components/KpStatusInline.vue';
import KpSignalBars from '@/components/KpSignalBars.vue';

const router = useRouter();
const $q = useQuasar();
const data = useDataStore();
const ui = useUiStore();
const open = (id: string) => router.push({ name: 'lock', params: { id } });

// A lock is "unadopted" only when explicitly discovered (adopted === false); locks
// predating adoption (no field) and adopted ones both show under Adopted. Static
// locks (coded padlocks, see createStaticLock) get their own section.
const adoptedLocks = computed(() => data.locks.filter((l) => l.adopted !== false && !l.static));
const staticLocks = computed(() => data.locks.filter((l) => l.static));
const codesOn = (id: string) => data.accessCodes.filter((c) => c.lockIds.includes(id)).length;

function addStatic(): void {
  $q.dialog({
    title: 'Add static lock',
    message:
      'A coded padlock or any lock with no electronics. Codes you assign to it are recorded and broadcast — nothing is pushed to a device.',
    prompt: {
      model: '',
      type: 'text',
      placeholder: 'Front gate padlock',
      outlined: true,
      isValid: (v: string) => !!v.trim(),
    },
    cancel: true,
    ok: { label: 'Add', color: 'primary', unelevated: true, noCaps: true },
  }).onOk((name: string) => {
    createStaticLock(name)
      .then(() => $q.notify({ type: 'positive', message: `Added ${name.trim()}` }))
      .catch((e: unknown) =>
        $q.notify({ type: 'negative', message: `Couldn't add static lock: ${String(e)}` }),
      );
  });
}
// settingMode false = the advert says it already has an admin — not adoptable by us.
const unadoptedLocks = computed(() =>
  data.locks.filter((l) => l.adopted === false && l.settingMode !== false),
);

/** Gateways that heard this lock in the last hour (at any strength), strongest first. */
function seenBy(l: Lock): { name: string; rssi: number }[] {
  const cutoff = Date.now() - 3_600_000;
  const sightings = data.lockStateById(l.id)?.sightings ?? {};
  return Object.entries(sightings)
    .filter(([, s]) => s.at?.toDate && s.at.toDate().getTime() >= cutoff)
    .map(([gwId, s]) => ({ name: data.gatewayById(gwId)?.name ?? gwId, rssi: s.rssi }))
    .sort((a, b) => b.rssi - a.rssi);
}

// Locally-initiated adoptions, so the button shows a spinner immediately (the row
// disappears once `adopted` flips, or once the gateway picks up the adopt job).
const requested = ref<Set<string>>(new Set());
function isAdopting(l: Lock): boolean {
  if (requested.value.has(l.id)) return true;
  return !!data
    .lockStateById(l.id)
    ?.ops?.some((o) => o.action === 'adopt' && o.state === 'pending');
}

async function adopt(l: Lock): Promise<void> {
  requested.value = new Set(requested.value).add(l.id);
  try {
    await adoptLock(l.id);
    $q.notify({ type: 'positive', message: `Adopting ${l.mac} — waiting for a gateway…` });
  } catch (e) {
    const next = new Set(requested.value);
    next.delete(l.id);
    requested.value = next;
    $q.notify({ type: 'negative', message: `Couldn't request adoption: ${String(e)}` });
  }
}
</script>

<style scoped lang="scss">
.kp-sec-head {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.5px;
  text-transform: uppercase;
  color: var(--kp-muted);
  margin: 0 2px 8px;
}
.kp-locktbl {
  display: grid;
  grid-template-columns: 2fr 1fr 0.9fr 0.9fr 0.7fr 0.9fr 0.7fr;
  padding: 11px 18px;
  align-items: center;
  border-bottom: 1px solid var(--kp-line-3);
  font-size: 12px;
}
.kp-unadopttbl {
  display: grid;
  grid-template-columns: 2fr 2fr 0.8fr;
  padding: 11px 18px;
  align-items: center;
  border-bottom: 1px solid var(--kp-line-3);
  font-size: 12px;
}
.kp-statictbl {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 14px;
  padding: 11px 18px;
  align-items: center;
  border-bottom: 1px solid var(--kp-line-3);
  font-size: 12px;
}
.kp-locktbl--head {
  background: var(--kp-surface-2);
  border-bottom: 1px solid var(--kp-line);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--kp-muted);
  text-transform: uppercase;
}
.kp-sub {
  font-size: 10.5px;
  color: var(--kp-faint);
}
.kp-lim {
  color: var(--kp-track);
}
.kp-empty {
  padding: 18px;
  font-size: 12px;
  color: var(--kp-faint);
}
@media (max-width: 720px) {
  .kp-tablescroll {
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
  }
  .kp-locktbl {
    grid-template-columns: 1fr auto auto;
    gap: 14px;
    padding: 11px 14px;
  }
  .kp-sm-hide {
    display: none;
  }
  .kp-unadopttbl {
    min-width: 520px;
  }
}
</style>
