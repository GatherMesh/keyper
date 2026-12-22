<template>
  <div v-if="lock && !lock.static" :class="{ 'kp-full': fullView }">
    <KpBackLink
      :label="fullView ? lock.name : 'All locks'"
      @click="fullView ? router.push({ query: {} }) : router.push({ name: 'locks' })"
    />
    <div class="kp-detail-grid">
      <!-- Left -->
      <div class="column q-gutter-md">
        <!-- Header card -->
        <div class="kp-card q-pa-lg">
          <div class="row items-start justify-between no-wrap q-mb-md">
            <div>
              <div class="row items-center no-wrap" style="gap: 6px">
                <div class="kp-detail__name">{{ lock.name }}</div>
                <q-btn
                  flat
                  dense
                  round
                  size="sm"
                  icon="edit"
                  class="kp-rename-btn"
                  @click="renameOpen = true"
                >
                  <q-tooltip>Rename lock</q-tooltip>
                </q-btn>
              </div>
              <div class="kp-detail__sub kp-mono">{{ lock.mac }} · fw {{ lock.fw }}</div>
            </div>
            <div class="row items-center q-gutter-xs no-wrap">
              <span
                v-if="lockState?.alertState === 'unreachable'"
                class="kp-statuschip"
                style="color: var(--kp-red); background: var(--kp-red-soft)"
              >
                <span class="kp-dot" style="background: var(--kp-red)" />Unreachable
              </span>
              <span class="kp-statuschip" :style="{ color: st.color, background: st.bg }">
                <span class="kp-dot" :style="{ background: st.dot }" />{{ st.label }}
              </span>
            </div>
          </div>
          <div class="kp-capgrid">
            <div class="kp-capcard">
              <div class="kp-capcard__label">Codes</div>
              <div
                class="kp-capcard__num kp-mono"
                :style="{ color: capacityColor(onLock.codes, ui.showCapacityWarnings) }"
              >
                {{ onLock.codes }} <span class="kp-capcard__lim">/ 200</span>
              </div>
            </div>
            <div class="kp-capcard">
              <div class="kp-capcard__label">Cards</div>
              <div
                class="kp-capcard__num kp-mono"
                :style="{ color: capacityColor(onLock.cards, ui.showCapacityWarnings) }"
              >
                {{ onLock.cards }} <span class="kp-capcard__lim">/ 200</span>
              </div>
            </div>
            <div class="kp-capcard">
              <div class="kp-capcard__label">Apps</div>
              <div class="kp-capcard__num kp-mono">
                {{ lock.apps }} <span class="kp-capcard__lim">/ ∞</span>
              </div>
            </div>
          </div>
          <div class="row items-center q-gutter-xs q-mt-md">
            <span class="kp-zonechip-label">Part of zones:</span>
            <span
              v-for="z in zoneChips"
              :key="z.id"
              class="kp-zonechip"
              @click="router.push({ name: 'zone', params: { id: z.id } })"
              >{{ z.name }}</span
            >
          </div>
        </div>

        <!-- Credentials (desired intent ⨉ actual state on the lock) -->
        <div class="kp-card overflow-hidden" :class="{ 'kp-full__target': fullView === 'creds' }">
          <div class="kp-section-head">
            <div>Credentials on this lock</div>
            <div class="row items-center no-wrap" style="gap: 10px">
              <q-btn
                v-if="fullView !== 'creds'"
                flat
                dense
                no-caps
                size="sm"
                label="See all"
                @click="router.push({ query: { full: 'creds' } })"
              />
              <div class="kp-seg row no-wrap">
                <div
                  class="kp-seg__item"
                  :class="{ 'kp-seg__item--on': credFilter === 'active' }"
                  @click="credFilter = 'active'"
                >
                  Active
                </div>
                <div
                  class="kp-seg__item"
                  :class="{ 'kp-seg__item--on': credFilter === 'all' }"
                  @click="credFilter = 'all'"
                >
                  All
                </div>
              </div>
              <span
                class="kp-statuschip"
                :style="{ color: jobBadge.color, background: jobBadge.bg }"
              >
                <span class="kp-dot" :style="{ background: jobBadge.dot }" />{{ jobBadge.label }}
              </span>
            </div>
          </div>
          <div class="kp-tablescroll kp-credscroll">
            <div class="kp-credtbl kp-credtbl--head">
              <div>Credential</div>
              <div>Type</div>
              <div>Sync state</div>
              <div class="text-right">Access window</div>
            </div>
            <template v-if="visibleCreds.length">
              <div v-for="c in visibleCreds" :key="c.id" class="kp-credtbl">
                <div>
                  <div class="text-weight-medium kp-mono" style="font-size: 12px">{{ c.value }}</div>
                  <div style="font-size: 10.5px; color: var(--kp-faint)">{{ c.id }}</div>
                  <div v-if="c.error" style="font-size: 10.5px; color: var(--kp-red)">
                    {{ c.error }}
                  </div>
                </div>
                <div>
                  <span
                    class="kp-pill"
                    :style="{ background: c.typeBadge.bg, color: c.typeBadge.color }"
                    >{{ c.type }}</span
                  >
                </div>
                <div>
                  <span
                    class="row inline items-center no-wrap"
                    :style="{ color: c.sync.color, fontSize: '11px', gap: '5px' }"
                  >
                    <span
                      class="kp-dot"
                      :style="{ background: c.sync.dot, width: '7px', height: '7px' }"
                    />{{ c.sync.label }}
                  </span>
                </div>
                <div class="text-right kp-mono" style="font-size: 11px; color: var(--kp-muted)">
                  {{ c.window }}
                </div>
              </div>
            </template>
            <div v-else-if="credFilter === 'active' && managedCreds.length" class="kp-credtbl-empty">
              No active credentials. Switch to “All” to see {{ managedCreds.length }} removed
              credential{{ managedCreds.length > 1 ? 's' : '' }}.
            </div>
            <div v-else class="kp-credtbl-empty">
              No managed credentials. Grant access via the control plane and the gateway will
              reconcile them onto this lock.
            </div>
          </div>
        </div>

        <!-- Pending operations — the open (pending/parked) jobs queued on lockState
             that a gateway has yet to run. Can run to a few hundred while a large
             booking provisions, so the list scrolls; settled ops drop off. Each can
             be force-cancelled, which fails the op and reports back to its source. -->
        <div class="kp-card overflow-hidden" :class="{ 'kp-full__target': fullView === 'ops' }">
          <div class="kp-section-head">
            <div>Pending operations</div>
            <q-btn
              v-if="fullView !== 'ops'"
              flat
              dense
              no-caps
              size="sm"
              label="See all"
              @click="router.push({ query: { full: 'ops' } })"
            />
            <span
              class="kp-statuschip"
              :style="{ color: jobBadge.color, background: jobBadge.bg }"
            >
              <span class="kp-dot" :style="{ background: jobBadge.dot }" />{{ opSummary }}
            </span>
          </div>
          <div v-if="opRows.length" class="kp-opscroll">
            <div v-for="op in opRows" :key="op.opId" class="kp-op">
              <div class="kp-op__head row items-center no-wrap">
                <span class="kp-dot" :style="{ background: op.dot }" />
                <div class="kp-op__body col">
                  <div class="row items-center no-wrap" style="gap: 7px">
                    <span class="kp-op__label">{{ op.label }}</span>
                    <span v-if="op.detail" class="kp-op__detail kp-mono">{{ op.detail }}</span>
                    <span class="kp-op__state" :style="{ color: op.color }">{{ op.stateLabel }}</span>
                  </div>
                  <div class="row items-center no-wrap" style="gap: 7px">
                    <span class="kp-op__id kp-mono">{{ op.opId }}</span>
                    <span v-if="op.attemptsLabel" class="kp-op__attempts">{{
                      op.attemptsLabel
                    }}</span>
                  </div>
                  <div v-if="op.error" class="kp-op__err">{{ op.error }}</div>
                </div>
                <q-btn
                  v-if="op.parked"
                  flat
                  dense
                  no-caps
                  size="sm"
                  label="Retry"
                  class="kp-op__retry"
                  :loading="retrying.has(op.opId)"
                  @click="retryOp(op)"
                >
                  <q-tooltip>Retry now — fresh attempt budget, claimable on the next poll</q-tooltip>
                </q-btn>
                <q-btn
                  v-if="!op.cancelled"
                  flat
                  dense
                  no-caps
                  size="sm"
                  label="Cancel"
                  class="kp-op__cancel"
                  :loading="cancelling.has(op.opId)"
                  @click="confirmCancel(op)"
                />
              </div>
            </div>
          </div>
          <div v-else class="kp-credtbl-empty">
            No pending operations. Every change has reconciled onto this lock.
          </div>
        </div>
      </div>

      <!-- Right -->
      <div class="column q-gutter-md">
        <!-- State — reconciliation + hardware (lockState/{id}) -->
        <div class="kp-card q-pa-md">
          <div class="row items-center justify-between no-wrap q-mb-sm">
            <div class="kp-meta__title" style="margin-bottom: 0">State</div>
            <span class="kp-statuschip" :style="{ color: jobBadge.color, background: jobBadge.bg }">
              <span class="kp-dot" :style="{ background: jobBadge.dot }" />{{ jobBadge.label }}
            </span>
          </div>
          <div class="kp-meta__row row items-center justify-between no-wrap">
            <span class="kp-meta__k">Battery</span>
            <span class="row items-center no-wrap" style="gap: 6px">
              <span class="kp-meta__v kp-mono">{{ lock.battery }}%</span>
              <q-btn
                flat
                dense
                round
                size="sm"
                icon="sync"
                class="kp-battery-sync"
                :loading="batterySyncing || batteryPending"
                :disable="!canUnlock"
                @click="syncBattery"
              >
                <q-tooltip>{{
                  canUnlock ? 'Sync battery level now' : 'Lock not adopted'
                }}</q-tooltip>
              </q-btn>
            </span>
          </div>
          <div
            v-if="lock.batteryHistory?.length"
            class="kp-meta__row row items-center justify-between no-wrap"
          >
            <span class="kp-meta__k">Est. life</span>
            <span class="row items-center no-wrap" style="gap: 8px">
              <svg
                v-if="batterySpark"
                class="kp-battery-spark"
                :viewBox="`0 0 ${SPARK_W} ${SPARK_H}`"
                :width="SPARK_W"
                :height="SPARK_H"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <polyline
                  :points="batterySpark"
                  fill="none"
                  :stroke="batteryColor(lock.battery)"
                  stroke-width="1.5"
                  stroke-linejoin="round"
                  stroke-linecap="round"
                />
              </svg>
              <span v-if="batteryEstimateLabel" class="kp-meta__v kp-mono">
                ~{{ batteryEstimateLabel.days }}d
                <q-tooltip
                  >Empty ~{{ batteryEstimateLabel.on }} ·
                  {{ batteryEstimateLabel.rate.toFixed(1) }}%/day</q-tooltip
                >
              </span>
              <span v-else class="kp-meta__v" style="color: var(--kp-faint)">Collecting…</span>
            </span>
          </div>
          <div class="kp-meta__row row items-center justify-between no-wrap">
            <span class="kp-meta__k">Signal</span>
            <span
              v-if="bestSighting"
              class="kp-meta__v kp-mono kp-signal-link row inline items-center no-wrap"
              style="gap: 6px"
              @click="signalOpen = true"
            >
              <KpSignalBars :rssi="bestSighting.rssi" />
              {{ bestSighting.rssi }} dBm
              <span class="kp-signal-link__hint"
                >{{ sightings.length }} gw{{ sightings.length > 1 ? 's' : '' }} ›</span
              >
            </span>
            <span
              v-else
              class="kp-meta__v kp-mono row inline items-center no-wrap"
              style="gap: 6px"
            >
              <KpSignalBars :offline="true" />
              No signal
            </span>
          </div>

          <div
            v-for="m in stateRows"
            :key="m.k"
            class="kp-meta__row row items-center justify-between no-wrap"
          >
            <span class="kp-meta__k">{{ m.k }}</span>
            <span class="kp-meta__v" :class="{ 'kp-mono': m.mono }">{{ m.v }}</span>
          </div>
        </div>

        <!-- Remote unlock — one-shot "open the door" command via the nearest gateway -->
        <div class="kp-card q-pa-md">
          <div class="row items-center justify-between no-wrap q-mb-sm">
            <div class="kp-meta__title" style="margin-bottom: 0">Door</div>
            <span
              v-if="unlockBadge"
              class="kp-statuschip"
              :style="{ color: unlockBadge.color, background: unlockBadge.bg }"
            >
              <span class="kp-dot" :style="{ background: unlockBadge.dot }" />{{ unlockBadge.label }}
            </span>
          </div>
          <div class="kp-unlock__note q-mb-sm">
            Sends an open command to the lock via the nearest gateway in range.
          </div>
          <q-btn
            unelevated
            no-caps
            icon="lock_open"
            class="kp-btn-unlock full-width"
            label="Unlock door"
            :loading="unlocking || unlockPending"
            :disable="!canUnlock"
            @click="confirmUnlock"
          />
          <div v-if="!canUnlock" class="kp-unlock__note q-mt-sm">
            This lock hasn’t been adopted yet, so it can’t be unlocked remotely.
          </div>
          <div v-else-if="unlockError" class="kp-unlock__note kp-unlock__note--err q-mt-sm">
            {{ unlockError }}
          </div>
        </div>

        <!-- IC cards — one-shot "read every card off the lock" command -->
        <div class="kp-card q-pa-md">
          <div class="row items-center justify-between no-wrap q-mb-sm">
            <div class="kp-meta__title" style="margin-bottom: 0">Cards on lock</div>
            <span
              v-if="lock.icCardsAt"
              class="kp-meta__v"
              style="color: var(--kp-faint); font-size: 12px"
              >{{ cardsListing || cardsPending ? 'Reading…' : `${lock.icCards?.length ?? 0} found` }}</span
            >
          </div>
          <q-btn
            unelevated
            no-caps
            icon="badge"
            class="kp-btn-ghost full-width"
            label="List all Cards"
            :loading="cardsListing || cardsPending"
            :disable="!canUnlock"
            @click="listAllCards"
          />
          <div v-if="!canUnlock" class="kp-unlock__note q-mt-sm">
            This lock hasn’t been adopted yet, so its cards can’t be read.
          </div>
          <div v-else-if="lock.icCards?.length" class="kp-cardlist q-mt-sm">
            <span v-for="c in lock.icCards" :key="c" class="kp-mono kp-cardlist__item">{{ c }}</span>
          </div>
          <div v-else-if="lock.icCardsAt" class="kp-unlock__note q-mt-sm">
            No cards are currently enrolled on this lock.
          </div>
        </div>

        <!-- Pin codes — one-shot "read every valid code off the lock" command -->
        <div class="kp-card q-pa-md">
          <div class="row items-center justify-between no-wrap q-mb-sm">
            <div class="kp-meta__title" style="margin-bottom: 0">Codes on lock</div>
            <span
              v-if="lock.pinCodesAt"
              class="kp-meta__v"
              style="color: var(--kp-faint); font-size: 12px"
              >{{ codesListing || codesPending ? 'Reading…' : `${lock.pinCodes?.length ?? 0} found` }}</span
            >
          </div>
          <q-btn
            unelevated
            no-caps
            icon="pin"
            class="kp-btn-ghost full-width"
            label="List all Codes"
            :loading="codesListing || codesPending"
            :disable="!canUnlock"
            @click="listAllCodes"
          />
          <div v-if="!canUnlock" class="kp-unlock__note q-mt-sm">
            This lock hasn’t been adopted yet, so its codes can’t be read.
          </div>
          <div v-else-if="lock.pinCodes?.length" class="kp-cardlist q-mt-sm">
            <span v-for="p in lock.pinCodes" :key="p.code" class="kp-mono kp-cardlist__item"
              >{{ p.code
              }}<span v-if="pinTypeLabel(p.type)" class="kp-cardlist__tag">{{
                pinTypeLabel(p.type)
              }}</span></span
            >
          </div>
          <div v-else-if="lock.pinCodesAt" class="kp-unlock__note q-mt-sm">
            No codes are currently valid on this lock.
          </div>
        </div>

        <!-- Access logs — one-shot "hand over every record since the last pull" -->
        <div class="kp-card q-pa-md">
          <div class="row items-center justify-between no-wrap q-mb-sm">
            <div class="kp-meta__title" style="margin-bottom: 0">Access logs</div>
            <span
              v-if="lock.accessLogsAt"
              class="kp-meta__v"
              style="color: var(--kp-faint); font-size: 12px"
              >{{
                logsPulling || logsPending
                  ? 'Pulling…'
                  : `${lock.accessLogsLastCount ?? 0} new · ${relative(lock.accessLogsAt)}`
              }}</span
            >
          </div>
          <q-btn
            unelevated
            no-caps
            icon="history"
            class="kp-btn-ghost full-width"
            label="Pull access logs"
            :loading="logsPulling || logsPending"
            :disable="!canUnlock"
            @click="pullAccessLogs"
          />
          <div v-if="!canUnlock" class="kp-unlock__note q-mt-sm">
            This lock hasn’t been adopted yet, so its logs can’t be read.
          </div>
          <div v-else class="kp-unlock__note q-mt-sm">
            Records land on the Logs page. Scheduled pulls are set under Settings.
          </div>
        </div>

        <!-- Lock settings — behaviour toggles applied via the nearest gateway -->
        <div class="kp-card q-pa-md">
          <div class="row items-center justify-between no-wrap q-mb-sm">
            <div class="kp-meta__title" style="margin-bottom: 0">Settings</div>
            <span
              v-if="settingsPending"
              class="kp-statuschip"
              :style="{ color: 'var(--kp-amber)', background: 'var(--kp-amber-soft)' }"
            >
              <span class="kp-dot" style="background: var(--kp-amber)" />Applying…
            </span>
          </div>
          <div
            v-for="m in settingsRows"
            :key="m.k"
            class="kp-meta__row row items-center justify-between no-wrap"
          >
            <span class="kp-meta__k">{{ m.k }}</span>
            <span class="kp-meta__v kp-mono">{{ m.v }}</span>
          </div>
          <q-btn
            unelevated
            no-caps
            icon="tune"
            class="kp-btn-ghost full-width q-mt-md"
            label="Manage settings"
            :disable="!canUnlock"
            @click="settingsOpen = true"
          />
          <div v-if="!canUnlock" class="kp-unlock__note q-mt-sm">
            This lock hasn’t been adopted yet, so its settings can’t be changed.
          </div>
        </div>

        <!-- Wipe & re-provision — the recovery hammer for a lock whose real
             contents have drifted from what keyper believes is on it -->
        <div class="kp-card q-pa-md">
          <div class="row items-center justify-between no-wrap q-mb-sm">
            <div class="kp-meta__title" style="margin-bottom: 0">Maintenance</div>
            <span
              v-if="clearing || clearPending"
              class="kp-statuschip"
              :style="{ color: 'var(--kp-amber)', background: 'var(--kp-amber-soft)' }"
            >
              <span class="kp-dot" style="background: var(--kp-amber)" />Wiping…
            </span>
          </div>
          <q-btn
            unelevated
            no-caps
            icon="restart_alt"
            class="kp-btn-ghost full-width"
            label="Wipe & re-provision"
            :loading="clearing || clearPending"
            :disable="!canUnlock"
            @click="confirmClearCredentials"
          />
          <div v-if="!canUnlock" class="kp-unlock__note q-mt-sm">
            This lock hasn’t been adopted yet, so it can’t be wiped.
          </div>
          <div v-else class="kp-unlock__note q-mt-sm">
            Clears every passcode and card saved on the lock — including anything added outside
            keyper — then re-adds everything that should be on it.
          </div>
          <q-btn
            flat
            no-caps
            icon="delete_outline"
            color="negative"
            class="full-width q-mt-md"
            label="Delete lock"
            @click="confirmDelete"
          />
          <!-- Dev tool: bulk random codes/cards to probe the lock's capacity. -->
          <q-btn
            unelevated
            no-caps
            icon="speed"
            class="kp-btn-ghost full-width q-mt-md"
            label="Stress test"
            :disable="!canUnlock"
            @click="stressOpen = true"
          />
        </div>
      </div>
    </div>

    <LockSignalDialog v-model="signalOpen" :lock-name="lock.name" :sightings="sightings" />
    <EditLockDialog v-model="renameOpen" :lock-id="lock.id" />
    <LockSettingsDialog v-model="settingsOpen" :lock-id="lock.id" />
    <LockStressTestDialog v-model="stressOpen" :lock-id="lock.id" />
  </div>

  <!-- Static lock (coded padlock): no hardware, so none of the above applies —
       just the name, the codes recorded against it, and delete. -->
  <div v-else-if="lock" style="max-width: 860px">
    <KpBackLink label="All locks" @click="router.push({ name: 'locks' })" />
    <div class="kp-card q-pa-lg q-mb-md">
      <div class="row items-start justify-between no-wrap" style="gap: 12px">
        <div>
          <div class="row items-center no-wrap" style="gap: 6px">
            <div class="kp-detail__name">{{ lock.name }}</div>
            <q-btn
              flat
              dense
              round
              size="sm"
              icon="edit"
              class="kp-rename-btn"
              @click="renameOpen = true"
            >
              <q-tooltip>Rename lock</q-tooltip>
            </q-btn>
          </div>
          <div class="kp-detail__sub">
            Static lock — coded by hand. Codes assigned to it are recorded and broadcast, never
            pushed to a device.
          </div>
        </div>
        <q-btn
          flat
          dense
          no-caps
          icon="delete_outline"
          color="negative"
          label="Delete"
          @click="confirmDeleteStatic"
        />
      </div>
    </div>

    <div class="kp-card overflow-hidden">
      <div class="kp-section-head">
        <div>Codes on this lock</div>
        <span class="kp-link" @click="router.push({ name: 'codes' })">Manage codes ›</span>
      </div>
      <div v-for="c in staticCodes" :key="c.id" class="kp-staticcode row items-center no-wrap">
        <div class="col ellipsis">{{ c.name }}</div>
        <div class="kp-mono text-weight-medium">{{ c.code }}</div>
      </div>
      <div v-if="!staticCodes.length" class="kp-unlock__note q-pa-md">
        No codes yet — create one on the Access codes page and pick this lock.
      </div>
    </div>

    <EditLockDialog v-model="renameOpen" :lock-id="lock.id" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { capacityColor, statusOf, batteryColor } from '@/utils/format';
import {
  predictBatteryLife,
  batteryPoints,
  currentCyclePoints,
  sparklinePoints,
} from '@/utils/battery';
import {
  unlockLock,
  syncLockBattery,
  requestICCardList,
  requestPinCodeList,
  requestAccessLogs,
  requestClearCredentials,
  cancelLockOp,
  retryLockOp,
  softDeleteLock,
  hardDeleteLock,
} from '@/services/locks';
import { useUiStore } from '@/stores/ui';
import { useAuthStore } from '@/stores/auth';
import type { Badge } from '@/utils/format';
import type { DesiredCredential, FsTimestamp, LockJobOp } from '@/data/access-control';
import KpBackLink from '@/components/KpBackLink.vue';
import LockSignalDialog, { type SignalSighting } from '@/components/LockSignalDialog.vue';
import EditLockDialog from '@/components/EditLockDialog.vue';
import LockSettingsDialog from '@/components/LockSettingsDialog.vue';
import LockStressTestDialog from '@/components/LockStressTestDialog.vue';
import KpSignalBars from '@/components/KpSignalBars.vue';

const route = useRoute();
const router = useRouter();
const $q = useQuasar();
const ui = useUiStore();
const data = useDataStore();
const auth = useAuthStore();

const signalOpen = ref(false);
const renameOpen = ref(false);
const settingsOpen = ref(false);
const stressOpen = ref(false);
const credFilter = ref<'active' | 'all'>('active');
/** ?full=creds|ops — show only that card, uncapped, as a "see all" page. */
const fullView = computed(() => {
  const f = route.query.full;
  return f === 'creds' || f === 'ops' ? f : null;
});
const unlocking = ref(false);
const batterySyncing = ref(false);
const cardsListing = ref(false);
const codesListing = ref(false);
const logsPulling = ref(false);
const clearing = ref(false);

const lock = computed(() => data.lockById(route.params.id as string));

// ── Static lock (coded padlock) — no hardware behind it, so the page is replaced
// by the codes recorded against it (accessCodes docs naming this lock).
const staticCodes = computed(() => {
  const id = lock.value?.id;
  return id ? data.accessCodes.filter((c) => c.lockIds.includes(id)) : [];
});
function confirmDeleteStatic() {
  const l = lock.value;
  if (!l) return;
  const n = staticCodes.value.length;
  $q.dialog({
    title: 'Delete static lock',
    message: `Delete “${l.name}”? It will be dropped from ${n} code${n === 1 ? '' : 's'}; the codes themselves stay.`,
    cancel: true,
    ok: { label: 'Delete', color: 'negative', unelevated: true, noCaps: true },
  }).onOk(() => {
    void removeStatic(l.id);
  });
}
function confirmDelete() {
  const l = lock.value;
  if (!l) return;
  $q.dialog({
    title: `Delete “${l.name}”`,
    message:
      'Neither option touches the physical lock — credentials already on it keep working until it is factory reset.',
    options: {
      type: 'radio',
      model: 'soft',
      items: [
        {
          label: 'Soft delete — hide it, keep its zones, credentials and history. Adopting it again brings it all back.',
          value: 'soft',
        },
        {
          label: 'Hard delete — permanently remove the lock, its ops, logs and keys, and drop it from every zone, code and card.',
          value: 'hard',
          color: 'negative',
        },
      ],
    },
    cancel: true,
    ok: { label: 'Delete', color: 'negative', unelevated: true, noCaps: true },
  }).onOk((mode: 'soft' | 'hard') => {
    void removeStatic(l.id, mode === 'hard');
  });
}
async function removeStatic(id: string, hard = true) {
  try {
    await (hard ? hardDeleteLock(id) : softDeleteLock(id));
    $q.notify({ type: 'positive', message: hard ? 'Lock deleted' : 'Lock hidden' });
    await router.push({ name: 'locks' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not delete lock',
      caption: e instanceof Error ? e.message : String(e),
    });
  }
}

const st = computed(() => statusOf(lock.value?.status ?? 'online'));
const zoneChips = computed(() => (lock.value ? data.zonesForLock(lock.value.id) : []));

// ── Reconciliation state (from lockState/{id}, written by the gateways) ──
const lockState = computed(() => (lock.value ? data.lockStateById(lock.value.id) : undefined));
const desired = computed(() => lock.value?.desired);

// ── Lock settings — last-confirmed behaviour toggles (locks/{mac}.settings),
// mirrored by the `set_*` gateway ops. Summarised in the side card; edited in the
// settings dialog. A pending `set_*` op means a change is mid-flight.
const SETTING_ACTIONS = ['set_auto_lock', 'set_passage_mode', 'set_sound', 'set_switch',
  'set_lamp', 'set_sensitivity', 'set_param', 'read_features'];
const settingsPending = computed(() =>
  (lockState.value?.ops ?? []).some(
    (o) => SETTING_ACTIONS.includes(o.action) && o.state === 'pending',
  ),
);
const settingsRows = computed(() => {
  const s = lock.value?.settings;
  const onOff = (v: boolean | undefined) => (v === undefined ? '—' : v ? 'On' : 'Off');
  const secs = s?.autoLockSeconds;
  const autoLock =
    secs === undefined ? '—' : secs <= 0 ? 'Off' : secs >= 60 ? `${Math.round(secs / 60)} min` : `${secs}s`;
  const vol = s?.soundVolume;
  const sound = vol === undefined ? '—' : vol <= 0 ? 'Off' : `Level ${vol}`;
  // Passage windows read better as the hours themselves than as on/off — a lock
  // can hold several ("06:00–11:00, 13:00–20:00"); see the Passage Mode page.
  const spec = s?.passageWindows;
  const windows = (spec ?? '')
    .split(';')
    .map((w) => /^[0-9a-f]{2}:(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(w))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => `${m[1]}:${m[2]}–${m[3]}:${m[4]}`);
  const passage =
    spec === undefined ? onOff(s?.passageMode) : windows.length ? windows.join(', ') : 'Off';
  return [
    { k: 'Auto-lock', v: autoLock },
    { k: 'Passage mode', v: passage },
    { k: 'Sound', v: sound },
    { k: 'Privacy lock', v: onOff(s?.privacyLock) },
    { k: 'Reset button', v: onOff(s?.resetButton) },
  ];
});

// ── Remote unlock — a one-shot `unlock` op queued by stamping `unlockRequested`.
// The op lands on lockState and the gateway runs it; we drive the button busy
// state and notifications off its lifecycle (pending → done/parked).
const unlockOp = computed(() => (lockState.value?.ops ?? []).find((o) => o.action === 'unlock'));
const unlockPending = computed(() => unlockOp.value?.state === 'pending');
const unlockError = computed(() =>
  unlockOp.value?.state === 'parked' ? (unlockOp.value.lastError ?? 'Unlock failed') : null,
);
// An unadopted lock holds no admin credentials, so it can't be opened remotely.
const canUnlock = computed(() => lock.value?.adopted !== false);

const unlockBadge = computed<Badge | null>(() => {
  const state = unlockOp.value?.state;
  if (state === 'pending')
    return {
      label: 'Unlocking…',
      color: 'var(--kp-amber)',
      bg: 'var(--kp-amber-soft)',
      dot: 'var(--kp-amber)',
    };
  if (state === 'parked')
    return {
      label: 'Unlock failed',
      color: 'var(--kp-red)',
      bg: 'var(--kp-red-soft)',
      dot: 'var(--kp-red)',
    };
  if (state === 'done')
    return {
      label: 'Unlocked',
      color: 'var(--kp-green)',
      bg: 'var(--kp-green-soft)',
      dot: 'var(--kp-green)',
    };
  return null;
});

function confirmUnlock() {
  const l = lock.value;
  if (!l || !canUnlock.value) return;
  $q.dialog({
    title: 'Unlock door',
    message: `Send an unlock command to “${l.name}”? The door will open once a nearby gateway reaches the lock.`,
    persistent: true,
    ok: { label: 'Unlock', unelevated: true, color: 'primary', noCaps: true },
    cancel: { label: 'Cancel', flat: true, noCaps: true },
  }).onOk(() => {
    void unlock();
  });
}

// Stamp the request, then hold the button busy until the op reaches a terminal
// state (or a timeout). The op is dropped from lockState once it converges, so
// treat pending → gone as success too.
async function unlock() {
  const l = lock.value;
  if (!l || unlocking.value) return;
  unlocking.value = true;
  try {
    await unlockLock(l.id);
  } catch (e) {
    unlocking.value = false;
    $q.notify({
      type: 'negative',
      message: 'Could not request unlock',
      caption: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  $q.notify({ type: 'info', message: 'Unlock requested — a nearby gateway will open the door.' });
  // eslint-disable-next-line prefer-const -- assigned below; the watch callback closes over it first
  let timer: ReturnType<typeof setTimeout>;
  const finish = (notify: () => void) => {
    if (!unlocking.value) return;
    unlocking.value = false;
    clearTimeout(timer);
    stop();
    notify();
  };
  const stop = watch(
    () => unlockOp.value?.state,
    (state, prev) => {
      if (state === 'parked')
        finish(() => {
          const caption = unlockOp.value?.lastError;
          $q.notify({
            type: 'negative',
            message: 'Unlock failed',
            ...(caption ? { caption } : {}),
          });
        });
      else if (state === 'done' || (prev === 'pending' && state === undefined))
        finish(() => $q.notify({ type: 'positive', message: 'Door unlocked.' }));
    },
  );
  timer = setTimeout(() => {
    if (!unlocking.value) return;
    unlocking.value = false;
    stop();
    $q.notify({
      type: 'warning',
      message: 'Unlock is taking longer than expected — it will run when a gateway reaches the lock.',
    });
  }, 30000);
}

// ── Battery sync — the same one-shot pattern as unlock. The fresh level lands on
// the lock doc (locks/{id}.battery), so `lock.battery` updates live on success.
const batteryOp = computed(() =>
  (lockState.value?.ops ?? []).find((o) => o.action === 'read_battery'),
);
const batteryPending = computed(() => batteryOp.value?.state === 'pending');

// ── Battery life prediction. The report path logs every reading into
// locks/{id}.batteryHistory; we fit a discharge trend over the current battery
// cycle and project an estimated remaining life (see @/utils/battery).
const SPARK_W = 88;
const SPARK_H = 22;
const batteryCycle = computed(() =>
  currentCyclePoints(batteryPoints(lock.value?.batteryHistory)),
);
const batteryEstimate = computed(() => predictBatteryLife(lock.value?.batteryHistory));
const batterySpark = computed(() =>
  batteryCycle.value.length >= 2 ? sparklinePoints(batteryCycle.value, SPARK_W, SPARK_H) : '',
);
const batteryEstimateLabel = computed(() => {
  const est = batteryEstimate.value;
  if (!est) return null;
  const d = est.depletionDate;
  const day = `${d.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]}`;
  return { days: est.daysRemaining, on: day, rate: est.ratePerDay };
});

async function syncBattery() {
  const l = lock.value;
  if (!l || !canUnlock.value || batterySyncing.value) return;
  batterySyncing.value = true;
  try {
    await syncLockBattery(l.id);
  } catch (e) {
    batterySyncing.value = false;
    $q.notify({
      type: 'negative',
      message: 'Could not request battery sync',
      caption: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  // eslint-disable-next-line prefer-const -- assigned below; the watch callback closes over it first
  let timer: ReturnType<typeof setTimeout>;
  const finish = (notify: () => void) => {
    if (!batterySyncing.value) return;
    batterySyncing.value = false;
    clearTimeout(timer);
    stop();
    notify();
  };
  const stop = watch(
    () => batteryOp.value?.state,
    (state, prev) => {
      if (state === 'parked')
        finish(() => {
          const caption = batteryOp.value?.lastError;
          $q.notify({
            type: 'negative',
            message: 'Battery sync failed',
            ...(caption ? { caption } : {}),
          });
        });
      else if (state === 'done' || (prev === 'pending' && state === undefined))
        finish(() =>
          $q.notify({ type: 'positive', message: `Battery: ${lock.value?.battery ?? '—'}%` }),
        );
    },
  );
  timer = setTimeout(() => {
    if (!batterySyncing.value) return;
    batterySyncing.value = false;
    stop();
    $q.notify({
      type: 'warning',
      message: 'Battery sync is taking longer than expected — it will run when a gateway reaches the lock.',
    });
  }, 30000);
}

// ── List IC cards — the same one-shot pattern as unlock/battery. The card
// numbers land on the lock doc (locks/{id}.icCards), so `lock.icCards` updates
// live on success.
const cardsOp = computed(() =>
  (lockState.value?.ops ?? []).find((o) => o.action === 'list_ic_cards'),
);
const cardsPending = computed(() => cardsOp.value?.state === 'pending');

// ── List pin codes — the pin twin of the card list. The codes land on the lock
// doc (locks/{id}.pinCodes), so `lock.pinCodes` updates live on success.
const codesOp = computed(() =>
  (lockState.value?.ops ?? []).find((o) => o.action === 'list_passcodes'),
);
const codesPending = computed(() => codesOp.value?.state === 'pending');

// ── Pull access logs — records go to logs/ (see Logs page); the lock doc only
// carries accessLogsAt / accessLogsLastCount for the status line.
const logsOp = computed(() =>
  (lockState.value?.ops ?? []).find((o) => o.action === 'read_access_logs'),
);
const logsPending = computed(() => logsOp.value?.state === 'pending');

// On-lock KeyboardPwdType → display tag. Permanent is the default case, so it
// stays untagged; anything windowed/exotic gets called out.
const PIN_TYPE_LABEL: Record<number, string> = { 2: 'count', 3: 'period', 4: 'cyclic' };
function pinTypeLabel(type: number): string {
  return PIN_TYPE_LABEL[type] ?? '';
}

// ── Wipe & re-provision — a one-shot `clear_credentials` op queued by stamping
// `clearCredentialsRequested`. The gateway clears every passcode + card off the
// lock; the backend empties `actual` and the reconciler re-adds everything still
// desired, so the rebuild shows up as ordinary pending ops in the jobs panel.
const clearOp = computed(() =>
  (lockState.value?.ops ?? []).find((o) => o.action === 'clear_credentials'),
);
const clearPending = computed(() => clearOp.value?.state === 'pending');

function confirmClearCredentials() {
  const l = lock.value;
  if (!l || !canUnlock.value || clearing.value) return;
  $q.dialog({
    title: 'Wipe & re-provision',
    message:
      `Clear EVERY passcode and card saved on “${l.name}” — including any added outside ` +
      'keyper — then re-add everything that should be on it? Codes and cards will not work ' +
      'until a gateway finishes re-provisioning them.',
    cancel: true,
    ok: { label: 'Wipe & re-provision', color: 'negative', unelevated: true, noCaps: true },
  }).onOk(() => {
    void clearCredentials();
  });
}

async function clearCredentials() {
  const l = lock.value;
  if (!l || !canUnlock.value || clearing.value) return;
  clearing.value = true;
  try {
    await requestClearCredentials(l.id);
  } catch (e) {
    clearing.value = false;
    $q.notify({
      type: 'negative',
      message: 'Could not request the wipe',
      caption: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  // eslint-disable-next-line prefer-const -- assigned below; the watch callback closes over it first
  let timer: ReturnType<typeof setTimeout>;
  const finish = (notify: () => void) => {
    if (!clearing.value) return;
    clearing.value = false;
    clearTimeout(timer);
    stop();
    notify();
  };
  const stop = watch(
    () => clearOp.value?.state,
    (state, prev) => {
      if (state === 'parked')
        finish(() => {
          const caption = clearOp.value?.lastError;
          $q.notify({
            type: 'negative',
            message: 'Wipe failed',
            ...(caption ? { caption } : {}),
          });
        });
      else if (state === 'done' || (prev === 'pending' && state === undefined))
        finish(() =>
          $q.notify({
            type: 'positive',
            message: 'Lock wiped — re-provisioning its codes and cards now.',
          }),
        );
    },
  );
  timer = setTimeout(() => {
    if (!clearing.value) return;
    clearing.value = false;
    stop();
    $q.notify({
      type: 'warning',
      message: 'The wipe is taking longer than expected — it will run when a gateway reaches the lock.',
    });
  }, 30000);
}

async function listAllCards() {
  const l = lock.value;
  if (!l || !canUnlock.value || cardsListing.value) return;
  cardsListing.value = true;
  try {
    await requestICCardList(l.id);
  } catch (e) {
    cardsListing.value = false;
    $q.notify({
      type: 'negative',
      message: 'Could not request card list',
      caption: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  // eslint-disable-next-line prefer-const -- assigned below; the watch callback closes over it first
  let timer: ReturnType<typeof setTimeout>;
  const finish = (notify: () => void) => {
    if (!cardsListing.value) return;
    cardsListing.value = false;
    clearTimeout(timer);
    stop();
    notify();
  };
  const stop = watch(
    () => cardsOp.value?.state,
    (state, prev) => {
      if (state === 'parked')
        finish(() => {
          const caption = cardsOp.value?.lastError;
          $q.notify({
            type: 'negative',
            message: 'Card list read failed',
            ...(caption ? { caption } : {}),
          });
        });
      else if (state === 'done' || (prev === 'pending' && state === undefined))
        finish(() =>
          $q.notify({
            type: 'positive',
            message: `Found ${lock.value?.icCards?.length ?? 0} card(s) on the lock.`,
          }),
        );
    },
  );
  timer = setTimeout(() => {
    if (!cardsListing.value) return;
    cardsListing.value = false;
    stop();
    $q.notify({
      type: 'warning',
      message: 'Card list read is taking longer than expected — it will run when a gateway reaches the lock.',
    });
  }, 30000);
}

async function pullAccessLogs() {
  const l = lock.value;
  if (!l || !canUnlock.value || logsPulling.value) return;
  logsPulling.value = true;
  try {
    await requestAccessLogs(l.id);
  } catch (e) {
    logsPulling.value = false;
    $q.notify({
      type: 'negative',
      message: 'Could not request access logs',
      caption: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  // eslint-disable-next-line prefer-const -- assigned below; the watch callback closes over it first
  let timer: ReturnType<typeof setTimeout>;
  const finish = (notify: () => void) => {
    if (!logsPulling.value) return;
    logsPulling.value = false;
    clearTimeout(timer);
    stop();
    notify();
  };
  const stop = watch(
    () => logsOp.value?.state,
    (state, prev) => {
      if (state === 'parked')
        finish(() => {
          const caption = logsOp.value?.lastError;
          $q.notify({
            type: 'negative',
            message: 'Access log pull failed',
            ...(caption ? { caption } : {}),
          });
        });
      else if (state === 'done' || (prev === 'pending' && state === undefined))
        finish(() =>
          $q.notify({
            type: 'positive',
            message: `Pulled ${lock.value?.accessLogsLastCount ?? 0} new record(s).`,
          }),
        );
    },
  );
  timer = setTimeout(() => {
    if (!logsPulling.value) return;
    logsPulling.value = false;
    stop();
    $q.notify({
      type: 'warning',
      message: 'Access log pull is taking longer than expected — it will run when a gateway reaches the lock.',
    });
  }, 30000);
}

async function listAllCodes() {
  const l = lock.value;
  if (!l || !canUnlock.value || codesListing.value) return;
  codesListing.value = true;
  try {
    await requestPinCodeList(l.id);
  } catch (e) {
    codesListing.value = false;
    $q.notify({
      type: 'negative',
      message: 'Could not request code list',
      caption: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  // eslint-disable-next-line prefer-const -- assigned below; the watch callback closes over it first
  let timer: ReturnType<typeof setTimeout>;
  const finish = (notify: () => void) => {
    if (!codesListing.value) return;
    codesListing.value = false;
    clearTimeout(timer);
    stop();
    notify();
  };
  const stop = watch(
    () => codesOp.value?.state,
    (state, prev) => {
      if (state === 'parked')
        finish(() => {
          const caption = codesOp.value?.lastError;
          $q.notify({
            type: 'negative',
            message: 'Code list read failed',
            ...(caption ? { caption } : {}),
          });
        });
      else if (state === 'done' || (prev === 'pending' && state === undefined))
        finish(() =>
          $q.notify({
            type: 'positive',
            message: `Found ${lock.value?.pinCodes?.length ?? 0} code(s) on the lock.`,
          }),
        );
    },
  );
  timer = setTimeout(() => {
    if (!codesListing.value) return;
    codesListing.value = false;
    stop();
    $q.notify({
      type: 'warning',
      message: 'Code list read is taking longer than expected — it will run when a gateway reaches the lock.',
    });
  }, 30000);
}

const TYPE_LABEL: Record<string, string> = {
  passcode: 'Code',
  ic_card: 'Card',
  fingerprint: 'Fingerprint',
};
const TYPE_BADGE: Record<string, Badge> = {
  passcode: { bg: 'var(--kp-blue-soft)', color: 'var(--kp-blue)' },
  ic_card: { bg: '#f1eae0', color: '#8a7048' },
  fingerprint: { bg: 'var(--kp-accent-soft)', color: 'var(--kp-accent-deep)' },
};

function fmtDate(ts?: FsTimestamp | null): string {
  if (!ts?.toDate) return '';
  const d = ts.toDate();
  const MONTHS = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${hh}:${mm}`;
}

function relative(ts?: FsTimestamp | null): string {
  if (!ts?.toDate) return 'never';
  const secs = Math.round((Date.now() - ts.toDate().getTime()) / 1000);
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function credWindow(dc?: DesiredCredential): string {
  if (!dc) return '—';
  if (!dc.present) return 'Revoked';
  const from = dc.validFrom ? fmtDate(dc.validFrom) : '';
  const to = dc.validTo ? fmtDate(dc.validTo) : '';
  if (!from && !to) return 'No expiry';
  if (from && to) return `${from} – ${to}`;
  return to ? `Until ${to}` : `From ${from}`;
}

const SYNC: Record<string, Badge> = {
  onLock: {
    label: 'On lock',
    color: 'var(--kp-green)',
    bg: 'var(--kp-green-soft)',
    dot: 'var(--kp-green)',
  },
  adding: {
    label: 'Adding…',
    color: 'var(--kp-amber)',
    bg: 'var(--kp-amber-soft)',
    dot: 'var(--kp-amber)',
  },
  removing: {
    label: 'Removing…',
    color: 'var(--kp-amber)',
    bg: 'var(--kp-amber-soft)',
    dot: 'var(--kp-amber)',
  },
  pendingAdd: {
    label: 'Pending add',
    color: 'var(--kp-tan)',
    bg: 'var(--kp-tan-soft)',
    dot: 'var(--kp-tan)',
  },
  pendingRemove: {
    label: 'Pending removal',
    color: 'var(--kp-tan)',
    bg: 'var(--kp-tan-soft)',
    dot: 'var(--kp-tan)',
  },
  failed: {
    label: 'Failed',
    color: 'var(--kp-red)',
    bg: 'var(--kp-red-soft)',
    dot: 'var(--kp-red)',
  },
  orphan: {
    label: 'Unmanaged on lock',
    color: 'var(--kp-red)',
    bg: 'var(--kp-red-soft)',
    dot: 'var(--kp-red)',
  },
  removed: {
    label: 'Removed',
    color: 'var(--kp-faint)',
    bg: 'var(--kp-surface-2)',
    dot: 'var(--kp-track)',
  },
};

interface CredRow {
  id: string;
  type: string;
  typeBadge: Badge;
  value: string;
  window: string;
  sync: Badge;
  error: string | null;
  active: boolean;
}

const managedCreds = computed<CredRow[]>(() => {
  const d = desired.value?.credentials ?? {};
  const a = lockState.value?.actual?.credentials ?? {};
  const ops = lockState.value?.ops ?? [];
  const openOp = new Map<string, LockJobOp>();
  for (const op of ops)
    if (op.state === 'pending' || op.state === 'parked') openOp.set(op.credId, op);

  const ids = [...new Set([...Object.keys(d), ...Object.keys(a)])];
  return ids.map((id) => {
    const dc = d[id];
    const ac = a[id];
    const op = openOp.get(id);
    const onLock = ac?.status === 'active';
    const wants = dc?.present === true;
    const type = (dc?.type ?? ac?.type ?? 'passcode') as string;

    let sync: Badge;
    if (op?.state === 'parked') sync = SYNC.failed!;
    else if (op?.state === 'pending')
      sync = op.action.startsWith('remove') ? SYNC.removing! : SYNC.adding!;
    else if (!dc && onLock) sync = SYNC.orphan!;
    else if (onLock && wants) sync = SYNC.onLock!;
    else if (onLock && !wants) sync = SYNC.pendingRemove!;
    else if (!onLock && wants) sync = SYNC.pendingAdd!;
    else sync = SYNC.removed!;

    return {
      id,
      type: TYPE_LABEL[type] ?? type,
      typeBadge: TYPE_BADGE[type] ?? TYPE_BADGE.passcode!,
      value: dc ? String(dc.value) : onLock ? String(ac?.value ?? '—') : '—',
      window: credWindow(dc),
      sync,
      error: op?.lastError ?? null,
      active: onLock || wants || !!op,
    };
  });
});

// Codes / cards the lock last reported as actually present (feeds the capacity cards).
const onLock = computed(() => {
  const n = { codes: 0, cards: 0 };
  for (const c of Object.values(lockState.value?.actual?.credentials ?? {}))
    if (c.status !== 'active') continue;
    else if (c.type === 'ic_card') n.cards++;
    else n.codes++;
  return n;
});

// Active = present on / heading to the lock; the rest are settled removals.
const visibleCreds = computed(() =>
  credFilter.value === 'active' ? managedCreds.value.filter((c) => c.active) : managedCreds.value,
);

// ── Job / reachability summary ──
const jobBadge = computed<Badge>(() => {
  const s = lockState.value?.status;
  if (!lockState.value)
    return {
      label: 'Not reconciled',
      color: 'var(--kp-faint)',
      bg: 'var(--kp-surface-2)',
      dot: 'var(--kp-track)',
    };
  if (s === 'parked')
    return {
      label: 'Needs attention',
      color: 'var(--kp-red)',
      bg: 'var(--kp-red-soft)',
      dot: 'var(--kp-red)',
    };
  if (s === 'pending')
    return {
      label: 'Reconciling',
      color: 'var(--kp-amber)',
      bg: 'var(--kp-amber-soft)',
      dot: 'var(--kp-amber)',
    };
  return {
    label: 'Synced',
    color: 'var(--kp-green)',
    bg: 'var(--kp-green-soft)',
    dot: 'var(--kp-green)',
  };
});

// ── Open ops queue — the pending / parked jobs sitting on lockState.ops that a
// gateway still has to run. We surface each one (action + target + outcome) so
// the queue is legible rather than just a count; done ops are dropped upstream.
const OP_LABEL: Record<string, string> = {
  ensure_passcode: 'Add passcode',
  remove_passcode: 'Remove passcode',
  ensure_card: 'Add card',
  remove_card: 'Remove card',
  ensure_fingerprint: 'Add fingerprint',
  remove_fingerprint: 'Remove fingerprint',
  adopt: 'Adopt lock',
  unlock: 'Unlock door',
  read_battery: 'Read battery',
  read_features: 'Refresh capabilities',
};
// Self-contained ops carry a sentinel credId and no real credential to show.
const SYNTHETIC_CREDS = new Set(['__adopt__', '__unlock__', '__battery__', '__settings__']);

interface OpRow {
  opId: string;
  credId: string;
  action: string;
  label: string;
  detail: string | null;
  stateLabel: string;
  color: string;
  dot: string;
  attempts: number;
  attemptsLabel: string | null;
  error: string | null;
  cancelled: boolean;
  parked: boolean;
}

const opRows = computed<OpRow[]>(() => {
  const ops = (lockState.value?.ops ?? []).filter(
    (o) => o.state === 'pending' || o.state === 'parked',
  );
  // Parked (needs attention) first, then pending; stable within each group.
  ops.sort((a, b) => (a.state === b.state ? 0 : a.state === 'parked' ? -1 : 1));
  return ops.map((o) => {
    const parked = o.state === 'parked';
    const value = o.payload?.value;
    const detail =
      o.action === 'read_features' ? null :
        value != null ? String(value) : SYNTHETIC_CREDS.has(o.credId) ? null : o.credId;
    const stateLabel = o.cancelled
      ? 'Cancelled'
      : parked
        ? 'Parked'
        : o.attempts > 0
          ? 'Retrying'
          : 'Pending';
    // Per-op attempt counter (replaces the job-level "Attempt" row in State):
    // how many times a gateway has run this specific op without success.
    const attemptsLabel =
      o.attempts > 0 ? `${o.attempts} attempt${o.attempts > 1 ? 's' : ''}` : null;
    return {
      opId: o.opId,
      credId: o.credId,
      action: o.action,
      label: OP_LABEL[o.action] ?? o.action,
      detail,
      stateLabel,
      color: parked ? 'var(--kp-red)' : 'var(--kp-amber)',
      dot: parked ? 'var(--kp-red)' : 'var(--kp-amber)',
      attempts: o.attempts,
      attemptsLabel,
      error: parked ? o.lastError : null,
      cancelled: !!o.cancelled,
      parked,
    };
  });
});

// Headline for the section chip: a pending/parked split, or "In sync" when empty.
const opSummary = computed(() => {
  const rows = opRows.value;
  if (!rows.length) return 'In sync';
  const parked = rows.filter((r) => r.color === 'var(--kp-red)').length;
  const pending = rows.length - parked;
  const parts: string[] = [];
  if (pending) parts.push(`${pending} pending`);
  if (parked) parts.push(`${parked} parked`);
  return parts.join(' · ');
});

// ── Manual cancellation. The client can't write lockState, so cancelling drops a
// request at locks/{mac}/opCancels and a Cloud Function forces the op to a
// cancelled park, revokes the credential intent that keeps re-creating it, and
// reports the failure back to the originating user/admin (see services/locks +
// functions/src/cancel.ts). We hold the row busy until the op leaves the list.
const cancelling = ref<Set<string>>(new Set());

function confirmCancel(op: OpRow) {
  if (cancelling.value.has(op.opId)) return;
  $q.dialog({
    title: 'Cancel operation',
    message: `Force-fail “${op.label}”? This reports the failure back to whatever requested it${
      op.credId && !SYNTHETIC_CREDS.has(op.credId)
        ? ' and revokes that credential on this lock'
        : ''
    }. Optionally note why:`,
    prompt: { model: '', type: 'text', label: 'Reason (optional)', outlined: true },
    persistent: true,
    ok: { label: 'Cancel op', unelevated: true, color: 'negative', noCaps: true },
    cancel: { label: 'Keep', flat: true, noCaps: true },
  }).onOk((reason: string) => {
    void runCancel(op, reason);
  });
}

// ── Manual retry — the inverse of cancel. Drops a request at locks/{mac}/
// opRetries; a Cloud Function resurrects the parked/cancelled op with a fresh
// attempt budget (re-asserting intent if a cancel revoked it). No confirm dialog:
// retrying is safe (worst case the op parks again) and this is a "make it go NOW"
// button. Busy until the op's row leaves the parked state (streamed lockState).
const retrying = ref<Set<string>>(new Set());

async function retryOp(op: OpRow) {
  const l = lock.value;
  if (!l || retrying.value.has(op.opId)) return;
  const next = new Set(retrying.value);
  next.add(op.opId);
  retrying.value = next;
  const clear = () => {
    const reset = new Set(retrying.value);
    reset.delete(op.opId);
    retrying.value = reset;
  };
  try {
    await retryLockOp(l.id, op.opId, auth.email || auth.displayName || 'admin');
    $q.notify({ type: 'info', message: `Retrying “${op.label}” — claimable on the next gateway poll.` });
  } catch (e) {
    clear();
    $q.notify({
      type: 'negative',
      message: 'Could not retry operation',
      caption: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  // Drop the busy flag once the op stops being parked (the function flipped it
  // back to pending), or after a timeout as a fallback.
  const stop = watch(
    opRows,
    (rows) => {
      if (rows.some((r) => r.opId === op.opId && r.parked)) return;
      clear();
      clearTimeout(timer);
      stop();
    },
    { deep: true },
  );
  const timer = setTimeout(() => {
    clear();
    stop();
  }, 15000);
}

async function runCancel(op: OpRow, reason: string) {
  const l = lock.value;
  if (!l) return;
  const next = new Set(cancelling.value);
  next.add(op.opId);
  cancelling.value = next;
  try {
    await cancelLockOp(l.id, op, auth.email || auth.displayName || 'admin', reason);
    $q.notify({ type: 'info', message: `Cancelling “${op.label}” — reporting the failure back.` });
  } catch (e) {
    const reset = new Set(cancelling.value);
    reset.delete(op.opId);
    cancelling.value = reset;
    $q.notify({
      type: 'negative',
      message: 'Could not cancel operation',
      caption: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  // Drop the busy flag once the op has actually left the queue (the function
  // parks it and the reconcile drops it), or after a timeout as a fallback.
  const stop = watch(
    opRows,
    (rows) => {
      if (rows.some((r) => r.opId === op.opId)) return;
      const reset = new Set(cancelling.value);
      reset.delete(op.opId);
      cancelling.value = reset;
      clearTimeout(timer);
      stop();
    },
    { deep: true },
  );
  const timer = setTimeout(() => {
    const reset = new Set(cancelling.value);
    reset.delete(op.opId);
    cancelling.value = reset;
    stop();
  }, 15000);
}

const candidateNames = computed(() =>
  (lockState.value?.candidates ?? []).map((gid) => data.gatewayById(gid)?.name ?? gid),
);

// A held lease only counts while its window is open. `lockedBy` is observability
// only and isn't cleared when the TTL lapses (e.g. the holding gateway dies), so
// we cross-check `availableAt` — the lease is live only while it's in the future.
const leaseHolder = computed(() => {
  const ls = lockState.value;
  if (!ls?.lockedBy) return null;
  const until = ls.availableAt?.toDate?.();
  if (!until || until.getTime() <= Date.now()) return null;
  // `lockedBy` is a gatewayId; resolve to its name like `candidateNames` does.
  return data.gatewayById(ls.lockedBy)?.name ?? ls.lockedBy;
});

// Relative time for a point in the future (lease expiry / retry backoff), the
// mirror of `relative()`. Falls back to an absolute date once it's a day out.
function whenLabel(ts?: FsTimestamp | null): string {
  if (!ts?.toDate) return '—';
  const secs = Math.round((ts.toDate().getTime() - Date.now()) / 1000);
  if (secs <= 0) return 'now';
  if (secs < 60) return `in ${secs}s`;
  if (secs < 3600) return `in ${Math.floor(secs / 60)}m`;
  if (secs < 86400) return `in ${Math.floor(secs / 3600)}h`;
  return fmtDate(ts);
}

interface StateRow {
  k: string;
  v: string;
  mono?: boolean;
}

const stateRows = computed<StateRow[]>(() => {
  const ls = lockState.value;
  const rows: StateRow[] = [
    { k: 'Last seen', v: lastSeenLabel.value, mono: true },
    {
      k: 'In range',
      v: candidateNames.value.length ? candidateNames.value.join(', ') : 'No gateway',
    },
  ];
  // A live lease shows who holds it and when it expires; otherwise surface when
  // the lock next becomes claimable (also covers retry backoff via `availableAt`).
  if (leaseHolder.value) {
    rows.push({ k: 'Leased by', v: leaseHolder.value });
    rows.push({ k: 'Lease until', v: whenLabel(ls?.availableAt), mono: true });
  } else {
    rows.push({
      k: 'Next available',
      v: ls?.availableAt ? whenLabel(ls.availableAt) : '—',
      mono: true,
    });
  }
  return rows;
});

// ── Signal — derived from gateway heartbeats (lockState.sightings) ──
// Each gateway that hears the lock records an RSSI + timestamp; we surface the
// strongest within the last hour and list them all in the dialog. Falls back to
// the lock's assigned gateway when no live heartbeats exist yet (seed-only demo).
const HOUR_MS = 60 * 60 * 1000;

const sightings = computed<SignalSighting[]>(() => {
  const ls = lockState.value;
  const l = lock.value;
  const now = Date.now();

  let raw: { gid: string; rssi: number; at: FsTimestamp | null }[] = Object.entries(
    ls?.sightings ?? {},
  )
    .map(([gid, s]) => ({ gid, rssi: s.rssi, at: s.at }))
    .filter((s) => s.at?.toDate && now - s.at.toDate().getTime() <= HOUR_MS);

  // Fallback: no live heartbeats — treat the assigned gateway as the sole sighting.
  if (!raw.length && l && l.status !== 'offline') {
    const gw = data.gateways.find((g) => g.name === l.gateway);
    raw = [{ gid: gw?.id ?? l.gateway, rssi: l.rssi, at: ls?.lastSeen ?? null }];
  }

  return raw
    .map((s) => ({
      gatewayId: s.gid,
      name: data.gatewayById(s.gid)?.name ?? s.gid,
      rssi: s.rssi,
      ago: s.at?.toDate ? relative(s.at) : 'just now',
    }))
    .sort((a, b) => b.rssi - a.rssi);
});

const bestSighting = computed(() => sightings.value[0] ?? null);

const lastSeenLabel = computed(() => {
  const ls = lockState.value;
  if (ls?.lastSeen?.toDate) return relative(ls.lastSeen);
  return lock.value?.status === 'offline' ? '1h ago' : 'just now';
});
</script>

<style scoped lang="scss">
.kp-detail-grid {
  display: grid;
  grid-template-columns: 1fr 320px;
  gap: 16px;
}
.kp-detail__name {
  font-size: 18px;
  font-weight: 600;
  letter-spacing: -0.2px;
}
.kp-detail__sub {
  font-size: 12px;
  color: var(--kp-faint);
  margin-top: 2px;
}
.kp-rename-btn {
  color: var(--kp-faint);
  font-size: 12px;
  &:hover {
    color: var(--kp-accent-deep);
  }
}
.kp-statuschip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  padding: 5px 11px;
  border-radius: 7px;
  white-space: nowrap;
}
.kp-statuschip .kp-dot {
  width: 7px;
  height: 7px;
}
.kp-capgrid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
}
.kp-capcard {
  background: var(--kp-surface-2);
  border: 1px solid var(--kp-line-2);
  border-radius: 9px;
  padding: 13px 15px;
}
.kp-capcard__label {
  font-size: 11px;
  color: var(--kp-muted);
  margin-bottom: 6px;
}
.kp-capcard__num {
  font-size: 22px;
  font-weight: 600;
}
.kp-capcard__lim {
  font-size: 14px;
  color: var(--kp-track);
}
.kp-zonechip-label {
  font-size: 11px;
  color: var(--kp-muted);
}
.kp-zonechip {
  font-size: 11px;
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
  padding: 3px 10px;
  border-radius: 20px;
  cursor: pointer;
  &:hover {
    background: #dcefe9;
  }
}
.kp-credtbl {
  display: grid;
  grid-template-columns: 1.6fr 1fr 1fr 1.2fr;
  padding: 10px 18px;
  align-items: center;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-credtbl--head {
  background: var(--kp-surface-2);
  border-bottom: 1px solid var(--kp-line-2);
  padding: 9px 18px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--kp-muted);
  text-transform: uppercase;
}
.kp-credtbl-empty {
  padding: 22px 18px;
  font-size: 12px;
  color: var(--kp-muted);
  line-height: 1.5;
}
.kp-meta__title {
  font-weight: 600;
  font-size: 13px;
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
  max-width: 60%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kp-signal-link {
  cursor: pointer;
  &:hover .kp-signal-link__hint {
    color: var(--kp-accent-deep);
  }
}
.kp-signal-link__hint {
  margin-left: 7px;
  font-size: 10.5px;
  color: var(--kp-faint);
}
.kp-unlock__note {
  font-size: 11px;
  color: var(--kp-faint);
  line-height: 1.5;
}
.kp-unlock__note--err {
  color: var(--kp-red);
}
.kp-btn-unlock {
  border: 1px solid var(--kp-accent-border);
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
  font-size: 12px;
}
.kp-btn-ghost {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 12px;
}
.kp-cardlist {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 140px;
  overflow-y: auto;
}
.kp-cardlist__item {
  padding: 3px 8px;
  border-radius: 6px;
  background: var(--kp-line-3);
  font-size: 11px;
}
/* Non-permanent pin-code type suffix (count / period / cyclic). */
.kp-cardlist__tag {
  margin-left: 6px;
  color: var(--kp-faint);
  font-size: 10px;
}
/* Credential / pending-op lists scroll so a few-hundred-deep list stays contained;
   ?full=creds|ops lifts the cap and hides every other card (the "See all" page). */
.kp-opscroll,
.kp-credscroll {
  max-height: 420px;
  overflow-y: auto;
}
.kp-full .kp-card:not(.kp-full__target) {
  display: none;
}
.kp-full .kp-detail-grid {
  grid-template-columns: 1fr;
}
.kp-full .kp-opscroll,
.kp-full .kp-credscroll {
  max-height: none;
}
.kp-op {
  padding: 9px 18px;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-op__head {
  gap: 9px;
  font-size: 12px;
}
.kp-op__head .kp-dot {
  width: 7px;
  height: 7px;
  flex: none;
  margin-top: 5px;
  align-self: flex-start;
}
.kp-op__body {
  min-width: 0;
}
.kp-op__label {
  color: var(--kp-ink);
  font-weight: 500;
}
.kp-op__detail {
  color: var(--kp-muted);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kp-op__state {
  margin-left: auto;
  font-size: 10.5px;
  white-space: nowrap;
}
.kp-op__id {
  font-size: 10.5px;
  color: var(--kp-faint);
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.kp-op__attempts {
  flex: none;
  margin-top: 2px;
  font-size: 10px;
  font-weight: 500;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--kp-surface-2);
  color: var(--kp-muted);
  white-space: nowrap;
}
.kp-op__err {
  margin-top: 3px;
  font-size: 10.5px;
  color: var(--kp-red);
  line-height: 1.4;
}
.kp-op__retry {
  flex: none;
  align-self: flex-start;
  color: var(--kp-green);
  font-size: 11px;
  &:hover {
    background: var(--kp-green-soft);
  }
}
.kp-op__cancel {
  flex: none;
  align-self: flex-start;
  color: var(--kp-red);
  font-size: 11px;
  &:hover {
    background: var(--kp-red-soft);
  }
}
.kp-battery-sync {
  color: var(--kp-faint);
  font-size: 13px;
  &:hover {
    color: var(--kp-accent-deep);
  }
}
.kp-battery-spark {
  display: block;
  opacity: 0.85;
}
@media (max-width: 900px) {
  .kp-detail-grid {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 720px) {
  .kp-tablescroll {
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
  }
  .kp-credtbl {
    min-width: 560px;
  }
}
@media (max-width: 640px) {
  .kp-capgrid {
    grid-template-columns: 1fr;
  }
}

/* Active / All segmented filter in the credentials section head */
.kp-seg {
  gap: 3px;
  background: var(--kp-line-3);
  border-radius: 8px;
  padding: 3px;
}
.kp-seg__item {
  padding: 4px 11px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  color: var(--kp-muted);
}
.kp-seg__item--on {
  background: #fff;
  color: var(--kp-ink);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.kp-staticcode {
  gap: 12px;
  padding: 10px 18px;
  border-bottom: 1px solid var(--kp-line-3);
  font-size: 12.5px;
  &:last-child {
    border-bottom: none;
  }
}
</style>
