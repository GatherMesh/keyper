<template>
  <div v-if="booking">
    <KpBackLink label="All bookings" @click="router.push({ name: 'bookings' })" />
    <div class="kp-detail-grid">
      <div class="column q-gutter-md">
        <!-- Header -->
        <div class="kp-card q-pa-lg">
          <div class="row items-start justify-between no-wrap">
            <div>
              <div class="kp-detail__name">{{ booking.name }}</div>
              <div style="font-size: 12px; color: var(--kp-faint); margin-top: 3px">
                {{ booking.org }} · {{ booking.dates }}
              </div>
            </div>
            <span class="kp-bstatus" :style="{ background: bs.bg, color: bs.color }">{{
              bs.label
            }}</span>
          </div>
          <div class="row items-center q-gutter-xs q-mt-md" style="flex-wrap: wrap">
            <span
              v-for="z in zoneChips"
              :key="z.name"
              class="kp-zonechip"
              @click="z.id && router.push({ name: 'zone', params: { id: z.id } })"
              >{{ z.name }}</span
            >
            <span v-if="addableZones.length" class="kp-zonechip kp-zonechip--add">
              + Add zone
              <q-menu auto-close>
                <q-list dense style="min-width: 180px">
                  <q-item
                    v-for="z in addableZones"
                    :key="z.id"
                    v-close-popup
                    clickable
                    :disable="addingZone"
                    @click="addZone(z.name)"
                  >
                    <q-item-section>{{ z.name }}</q-item-section>
                  </q-item>
                </q-list>
              </q-menu>
            </span>
          </div>
        </div>

        <!-- Users -->
        <div class="kp-card overflow-hidden">
          <div class="kp-section-head">
            <div>Users &amp; hosts in this booking</div>
            <q-btn
              unelevated
              no-caps
              dense
              class="kp-btn-soft"
              label="+ Add user"
              @click="addUser.openFor(booking.id)"
            />
          </div>
          <div class="kp-tablescroll">
            <div class="kp-guesttbl kp-guesttbl--head">
              <div>User</div>
              <div>Role</div>
              <div>Code</div>
              <div>Card</div>
              <div>App</div>
            </div>
            <div
              v-for="u in guests"
              :key="u.id"
              class="kp-guesttbl kp-row"
              @click="router.push({ name: 'user', params: { id: u.id } })"
            >
              <div class="row items-center no-wrap" style="gap: 10px">
                <span class="kp-avatar" :style="{ background: u.avBg, color: u.avColor }">{{
                  u.initials
                }}</span>
                <div>
                  <div class="text-weight-medium">{{ u.name }}</div>
                  <div style="font-size: 10px; color: var(--kp-faint)">{{ u.email }}</div>
                </div>
              </div>
              <div>
                <span class="kp-pill" :style="{ background: u.role.bg, color: u.role.color }">{{
                  u.role.label
                }}</span>
              </div>
              <div class="kp-mono" style="font-size: 11.5px; color: var(--kp-ink-2)">
                {{ u.code }}
              </div>
              <div
                class="kp-mono"
                style="font-size: 11px"
                :style="{ color: u.cardOk ? 'var(--kp-ink-2)' : 'var(--kp-red)' }"
              >
                {{ u.card }}
              </div>
              <div>
                <span class="kp-pill" :style="{ background: u.app.bg, color: u.app.color }">{{
                  u.appLabel
                }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="column q-gutter-md">
        <KpMetaList title="Booking details" :items="meta" />
        <div class="kp-card q-pa-md">
          <div class="kp-meta__title">Actions</div>
          <div class="column q-gutter-xs">
            <q-btn
              unelevated
              no-caps
              align="left"
              class="kp-btn-soft"
              label="+ Add user"
              @click="addUser.openFor(booking.id)"
            />
            <q-btn
              unelevated
              no-caps
              align="left"
              class="kp-btn-plain"
              label="Edit access window"
              @click="editWindow = true"
            />
          </div>
        </div>
      </div>
    </div>

    <EditAccessWindowDialog v-model="editWindow" :booking-id="booking.id" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { bookingStatus, avatar, initials, appBadge, roleBadge } from '@/utils/format';
import { useAddUserStore } from '@/stores/add-user';
import { addZoneToBooking } from '@/services/bookings';
import KpBackLink from '@/components/KpBackLink.vue';
import KpMetaList from '@/components/KpMetaList.vue';
import EditAccessWindowDialog from '@/components/EditAccessWindowDialog.vue';

const route = useRoute();
const router = useRouter();
const $q = useQuasar();
const addUser = useAddUserStore();
const data = useDataStore();

const booking = computed(() => data.bookingById(route.params.id as string));
const editWindow = ref(false);
const bs = computed(() => bookingStatus(booking.value?.status ?? 'upcoming'));

const zoneChips = computed(
  () => booking.value?.zones.map((n) => ({ name: n, id: data.zoneByName(n)?.id })) ?? [],
);

// Zones not yet on this booking — the "+ Add zone" menu.
const addableZones = computed(() =>
  data.zones.filter((z) => !(booking.value?.zones ?? []).includes(z.name)),
);
const addingZone = ref(false);

async function addZone(zoneName: string) {
  if (addingZone.value || !booking.value) return;
  addingZone.value = true;
  try {
    await addZoneToBooking(booking.value.id, zoneName);
    $q.notify({
      type: 'positive',
      message: `${zoneName} added`,
      caption: 'Provisioning its locks',
    });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not add zone',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    addingZone.value = false;
  }
}

const guests = computed(() =>
  (booking.value ? data.usersForBooking(booking.value.id) : []).map((u) => {
    const [avBg, avColor] = avatar(u.name);
    return {
      ...u,
      initials: initials(u.name),
      avBg,
      avColor,
      role: roleBadge(u.type),
      app: appBadge(u.app),
      appLabel: u.app,
    };
  }),
);

const meta = computed(() => {
  const b = booking.value;
  if (!b) return [];
  return [
    { k: 'Organisation', v: b.org },
    { k: 'Host', v: b.host },
    { k: 'Dates', v: b.dates },
    { k: 'Users', v: String(b.users) },
    { k: 'Locks reached', v: String(data.affectedLocks(b.zones)) },
    { k: 'Source', v: 'Venue360' },
  ];
});
</script>

<style scoped lang="scss">
.kp-detail-grid {
  display: grid;
  grid-template-columns: 1fr 320px;
  gap: 16px;
}
.kp-detail__name {
  font-size: 19px;
  font-weight: 600;
  letter-spacing: -0.2px;
}
.kp-bstatus {
  font-size: 12px;
  padding: 5px 12px;
  border-radius: 7px;
}
.kp-zonechip {
  font-size: 11.5px;
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
  padding: 4px 11px;
  border-radius: 20px;
  cursor: pointer;
  &:hover {
    background: #dcefe9;
  }
}
.kp-zonechip--add {
  background: #fff;
  border: 1px dashed var(--kp-line);
  color: var(--kp-muted);
  &:hover {
    background: var(--kp-surface-2);
  }
}
.kp-guesttbl {
  display: grid;
  grid-template-columns: 1.6fr 0.7fr 0.8fr 1.2fr 0.9fr;
  padding: 11px 18px;
  align-items: center;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-guesttbl--head {
  background: var(--kp-surface-2);
  border-bottom: 1px solid var(--kp-line-2);
  padding: 9px 18px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--kp-muted);
  text-transform: uppercase;
}
.kp-avatar {
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 600;
}
.kp-meta__title {
  font-weight: 600;
  font-size: 13px;
  margin-bottom: 13px;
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
  .kp-guesttbl {
    min-width: 640px;
  }
}
</style>
