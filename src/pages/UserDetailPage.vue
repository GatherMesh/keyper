<template>
  <div v-if="user">
    <KpBackLink :label="backLabel" @click="goBack" />
    <div class="kp-detail-grid">
      <div class="column q-gutter-md">
        <!-- Header -->
        <div class="kp-card q-pa-lg">
          <div class="row items-center no-wrap" style="gap: 14px">
            <span class="kp-bigavatar" :style="{ background: avBg, color: avColor }">{{
              initials(user.name)
            }}</span>
            <div class="col">
              <div style="font-size: 18px; font-weight: 600">{{ user.name }}</div>
              <div style="font-size: 12px; color: var(--kp-muted)">
                {{ user.email }} · {{ user.role }}
              </div>
            </div>
            <span class="kp-statuslabel" :style="{ background: ab.bg, color: ab.color }">{{
              statusLabel
            }}</span>
          </div>
        </div>

        <!-- Credentials -->
        <div class="kp-card q-pa-lg">
          <div class="kp-meta__title">Credentials</div>
          <div class="kp-credgrid">
            <div class="kp-cred">
              <div class="kp-cred__label"><q-icon name="dialpad" size="13px" /> Pin code</div>
              <div class="kp-cred__big kp-mono">{{ user.code || '—' }}</div>
              <div class="kp-link q-mt-sm" :class="{ 'kp-link--busy': busy }" @click="resetCode">
                Reset code
              </div>
            </div>
            <div class="kp-cred">
              <div class="kp-cred__label"><q-icon name="badge" size="13px" /> RFID card</div>
              <div
                class="kp-cred__mono kp-mono"
                :style="{ color: user.cardOk ? 'var(--kp-ink)' : 'var(--kp-red)' }"
              >
                {{ user.card ?? '—' }}
              </div>
              <div class="kp-link q-mt-sm" @click="editCardOpen = true">{{ cardAction }}</div>
            </div>
            <div class="kp-cred">
              <div class="kp-cred__label"><q-icon name="smartphone" size="13px" /> App</div>
              <div class="kp-cred__app" :style="{ color: ab.color }">{{ user.app }}</div>
              <div style="font-size: 10.5px; color: var(--kp-faint); margin-top: 8px">
                {{ user.appDevice }}
              </div>
            </div>
          </div>
        </div>

        <!-- Zone access -->
        <div class="kp-card overflow-hidden">
          <div class="kp-section-head">
            Zone access — credentials written to {{ lockCount }} locks
          </div>
          <div
            v-for="z in access"
            :key="z.name"
            class="kp-row kp-accessrow row items-center no-wrap"
            @click="z.id && router.push({ name: 'zone', params: { id: z.id } })"
          >
            <span class="kp-zoneicon"><q-icon name="grid_view" size="13px" /></span>
            <div class="col">
              <div class="text-weight-medium" style="font-size: 12.5px">{{ z.name }}</div>
              <div style="font-size: 10.5px; color: var(--kp-faint)">{{ z.lockSummary }}</div>
            </div>
            <div class="row q-gutter-xs">
              <span v-for="v in z.via" :key="v" class="kp-viachip">{{ v }}</span>
            </div>
            <div class="kp-mono kp-accessrow__window">{{ accessWindow }}</div>
          </div>
        </div>
      </div>

      <div class="column q-gutter-md">
        <KpMetaList title="Details" :items="meta" />
        <div class="kp-card q-pa-md">
          <div class="kp-meta__title">Card administration</div>
          <div class="column q-gutter-xs">
            <q-btn unelevated no-caps align="left" class="kp-btn-plain" label="Send app invite" />
            <q-btn
              unelevated
              no-caps
              align="left"
              class="kp-btn-danger"
              label="Revoke all access"
              :loading="revoking"
              :disable="busy"
              @click="revokeAccess"
            />
            <q-btn
              unelevated
              no-caps
              align="left"
              class="kp-btn-danger"
              label="Delete user"
              :loading="deleting"
              :disable="busy"
              @click="removeUser"
            />
          </div>
        </div>
      </div>
    </div>

    <EditCardDialog v-if="user" v-model="editCardOpen" :user-id="user.id" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { avatar, initials, appBadge } from '@/utils/format';
import { deleteUser, resetUserCode, revokeUserAccess } from '@/services/users';
import KpBackLink from '@/components/KpBackLink.vue';
import KpMetaList from '@/components/KpMetaList.vue';
import EditCardDialog from '@/components/EditCardDialog.vue';

const route = useRoute();
const router = useRouter();
const $q = useQuasar();
const data = useDataStore();

const user = computed(() => data.userById(route.params.id as string));

const resetting = ref(false);
const revoking = ref(false);
const deleting = ref(false);
const busy = computed(() => resetting.value || revoking.value || deleting.value);

async function resetCode() {
  if (busy.value || !user.value) return;
  resetting.value = true;
  try {
    const code = await resetUserCode(user.value.id);
    $q.notify({ type: 'positive', message: 'Code reset', caption: `New code: ${code}` });
  } catch (e) {
    $q.notify({ type: 'negative', message: 'Could not reset code', caption: errText(e) });
  } finally {
    resetting.value = false;
  }
}

async function revokeAccess() {
  if (busy.value || !user.value) return;
  revoking.value = true;
  try {
    await revokeUserAccess(user.value.id);
    $q.notify({ type: 'positive', message: 'All access revoked' });
  } catch (e) {
    $q.notify({ type: 'negative', message: 'Could not revoke access', caption: errText(e) });
  } finally {
    revoking.value = false;
  }
}

function removeUser() {
  if (busy.value || !user.value) return;
  const u = user.value;
  $q.dialog({
    title: 'Delete user',
    message: `Remove ${u.name} and revoke their credentials from every lock?`,
    cancel: true,
    ok: { label: 'Delete', color: 'negative', noCaps: true, unelevated: true },
  }).onOk(() => {
    deleting.value = true;
    deleteUser(u.id)
      .then(() => {
        $q.notify({ type: 'positive', message: 'User deleted' });
        goBack();
      })
      .catch((e) => {
        $q.notify({ type: 'negative', message: 'Could not delete user', caption: errText(e) });
      })
      .finally(() => {
        deleting.value = false;
      });
  });
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const booking = computed(() => (user.value?.bId ? data.bookingById(user.value.bId) : undefined));
const avBg = computed(() => avatar(user.value?.name ?? '')[0]);
const avColor = computed(() => avatar(user.value?.name ?? '')[1]);
const ab = computed(() => appBadge(user.value?.app ?? ''));

const editCardOpen = ref(false);
const cardAction = computed(() => (user.value?.cardOk ? 'Edit card' : 'Assign card from pool'));
const statusLabel = computed(() => {
  const t = user.value?.type;
  return t === 'staff' ? 'Staff · permanent' : t === 'host' ? 'Host' : 'Guest · time-limited';
});
// Guests' access window is bound to their booking — see data.accessWindowFor.
const accessWindow = computed(() => (user.value ? data.accessWindowFor(user.value) : ''));

const accessZones = computed(() => {
  const u = user.value;
  if (!u) return [];
  const names =
    u.type === 'guest'
      ? (booking.value?.zones ?? ['Reception & Foyer'])
      : data.zones.map((z) => z.name);
  return names.map((n) => data.zoneByName(n)).filter(Boolean);
});
const lockCount = computed(() => {
  const set = new Set<string>();
  accessZones.value.forEach((z) => z!.lockIds.forEach((id) => set.add(id)));
  return set.size;
});
const access = computed(() =>
  accessZones.value.map((z) => ({
    name: z!.name,
    id: z!.id,
    lockSummary: z!.lockIds.map((id) => data.lockById(id)?.name).join(', '),
    via: user.value?.cardOk ? ['Code', 'Card', 'App'] : ['Code', 'App'],
  })),
);

const backLabel = computed(() => booking.value?.name ?? 'Bookings');
function goBack() {
  if (booking.value) void router.push({ name: 'booking', params: { id: booking.value.id } });
  else void router.push({ name: 'bookings' });
}

const meta = computed(() => {
  const u = user.value;
  if (!u) return [];
  return [
    { k: 'Email', v: u.email },
    { k: 'Booking', v: u.booking },
    { k: 'Role', v: u.role },
    { k: 'Access window', v: accessWindow.value },
    { k: 'Source', v: u.type === 'guest' ? 'Venue360' : 'Manual' },
  ];
});
</script>

<style scoped lang="scss">
.kp-detail-grid {
  display: grid;
  grid-template-columns: 1fr 330px;
  gap: 16px;
}
.kp-meta__title {
  font-weight: 600;
  font-size: 13px;
  margin-bottom: 13px;
}
.kp-bigavatar {
  width: 48px;
  height: 48px;
  flex: none;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 17px;
  font-weight: 600;
}
.kp-statuslabel {
  font-size: 11px;
  padding: 5px 11px;
  border-radius: 7px;
}
.kp-credgrid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
}
.kp-cred {
  border: 1px solid var(--kp-line-2);
  border-radius: 9px;
  padding: 14px;
  background: var(--kp-surface-2);
}
.kp-cred__label {
  font-size: 11px;
  color: var(--kp-muted);
  margin-bottom: 8px;
  display: flex;
  align-items: center;
  gap: 6px;
}
.kp-cred__big {
  font-size: 20px;
  font-weight: 600;
  letter-spacing: 3px;
}
.kp-cred__mono {
  font-size: 13px;
  font-weight: 600;
}
.kp-cred__app {
  font-size: 14px;
  font-weight: 600;
}
.kp-cred__note {
  margin-top: 12px;
  font-size: 11px;
  color: var(--kp-faint);
  background: var(--kp-surface-2);
  border: 1px solid var(--kp-line-2);
  border-radius: 8px;
  padding: 9px 12px;
}
.kp-accessrow {
  gap: 12px;
  padding: 11px 18px;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-zoneicon {
  width: 24px;
  height: 24px;
  flex: none;
  border-radius: 7px;
  background: var(--kp-accent-soft);
  color: var(--kp-accent);
  display: flex;
  align-items: center;
  justify-content: center;
}
.kp-viachip {
  font-size: 10px;
  background: #f0ebe1;
  color: #6b655c;
  padding: 2px 8px;
  border-radius: 20px;
}
.kp-accessrow__window {
  font-size: 11px;
  color: var(--kp-muted);
  width: 130px;
  text-align: right;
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
.kp-btn-danger {
  border: 1px solid #ecd6d0;
  background: #fff;
  color: #b14a38;
  font-size: 12px;
}
.kp-link--busy {
  opacity: 0.5;
  pointer-events: none;
}
@media (max-width: 900px) {
  .kp-detail-grid {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 640px) {
  .kp-credgrid {
    grid-template-columns: 1fr;
  }
}
</style>
