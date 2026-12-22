<template>
  <div v-if="zone">
    <KpBackLink label="All zones" @click="router.push({ name: 'zones' })" />
    <div class="kp-detail-grid">
      <div class="column q-gutter-md">
        <!-- Header -->
        <div class="kp-card q-pa-lg">
          <div class="row items-center no-wrap" style="gap: 14px">
            <span class="kp-zone-hero"><q-icon name="grid_view" size="20px" /></span>
            <div class="col">
              <div style="font-size: 18px; font-weight: 600">{{ zone.name }}</div>
              <div style="font-size: 12px; color: var(--kp-faint)">
                {{ zone.type }} · {{ zone.lockIds.length }} lock{{
                  zone.lockIds.length > 1 ? 's' : ''
                }}
                required
              </div>
            </div>
          </div>
        </div>

        <!-- Required locks -->
        <div class="kp-card overflow-hidden">
          <div class="q-pa-md" style="border-bottom: 1px solid var(--kp-line-2)">
            <div style="font-weight: 600; font-size: 13px">Required locks</div>
            <div style="font-size: 11px; color: var(--kp-faint); margin-top: 2px">
              A user granted this zone gets their code, card &amp; app written to every lock below.
            </div>
          </div>
          <div
            v-for="l in zoneLocks"
            :key="l.id"
            class="kp-row kp-zonelock row items-center no-wrap"
            @click="router.push({ name: 'lock', params: { id: l.id } })"
          >
            <span class="kp-lockicon"><q-icon name="lock" size="14px" /></span>
            <div class="col">
              <div class="text-weight-medium" style="font-size: 12.5px">{{ l.name }}</div>
              <div class="kp-mono" style="font-size: 10.5px; color: var(--kp-faint)">
                {{ l.mac }} · {{ l.gateway }}
              </div>
            </div>
            <div
              class="kp-mono"
              style="font-size: 11px"
              :style="{ color: capacityColor(l.codes, ui.showCapacityWarnings) }"
            >
              {{ l.codes }}<span style="color: var(--kp-track)">/200</span>
            </div>
            <KpStatusInline :status="l.status" />
          </div>
          <div class="q-pa-md">
            <q-btn
              unelevated
              no-caps
              dense
              class="kp-btn-plain"
              label="+ Add lock to zone"
              @click="addLockOpen = true"
            />
          </div>
        </div>

        <!-- Who has access -->
        <div class="kp-card overflow-hidden">
          <div class="kp-section-head">Who has access</div>
          <div v-for="(a, i) in access" :key="i" class="kp-accessrow row items-center no-wrap">
            <div class="col">
              <div class="text-weight-medium" style="font-size: 12.5px">{{ a.who }}</div>
              <div style="font-size: 10.5px; color: var(--kp-faint)">{{ a.booking }}</div>
            </div>
            <div class="kp-mono" style="font-size: 11px; color: var(--kp-muted)">
              {{ a.window }}
            </div>
          </div>
        </div>
      </div>

      <div class="column q-gutter-md">
        <ZoneLockControls :locks="zoneLocks" :zone-name="zone.name" />
      </div>
    </div>

    <AddLockToZoneDialog v-model="addLockOpen" :zone-id="zone.id" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useDataStore } from '@/stores/data';
import type { Lock } from '@/data/access-control';
import { capacityColor } from '@/utils/format';
import { useUiStore } from '@/stores/ui';
import KpBackLink from '@/components/KpBackLink.vue';
import KpStatusInline from '@/components/KpStatusInline.vue';
import AddLockToZoneDialog from '@/components/AddLockToZoneDialog.vue';
import ZoneLockControls from '@/components/ZoneLockControls.vue';

const route = useRoute();
const router = useRouter();
const ui = useUiStore();
const data = useDataStore();
const addLockOpen = ref(false);

const zone = computed(() => data.zoneById(route.params.id as string));
const zoneLocks = computed(
  () =>
    (zone.value ? zone.value.lockIds.map((id) => data.lockById(id)).filter(Boolean) : []) as Lock[],
);

const access = computed(() => {
  const z = zone.value;
  if (!z) return [];
  const using = data.bookings.filter((b) => b.zones.includes(z.name) && b.status !== 'past');
  if (!using.length)
    return [{ who: 'Staff only', booking: 'Permanent facility access', window: 'Permanent' }];
  return using.map((b) => ({
    who: b.name,
    booking: `${b.users} users · host ${b.host}`,
    window: b.dates,
  }));
});

</script>

<style scoped lang="scss">
.kp-detail-grid {
  display: grid;
  grid-template-columns: 1fr 320px;
  gap: 16px;
}
.kp-zone-hero {
  width: 44px;
  height: 44px;
  flex: none;
  border-radius: 10px;
  background: var(--kp-accent-soft);
  color: var(--kp-accent);
  display: flex;
  align-items: center;
  justify-content: center;
}
.kp-zonelock {
  gap: 12px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--kp-line-3);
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
.kp-accessrow {
  gap: 11px;
  padding: 11px 18px;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-btn-plain {
  border: 1px solid var(--kp-line);
  background: #fff;
  color: var(--kp-ink-2);
  font-size: 11.5px;
}
@media (max-width: 900px) {
  .kp-detail-grid {
    grid-template-columns: 1fr;
  }
}
</style>
