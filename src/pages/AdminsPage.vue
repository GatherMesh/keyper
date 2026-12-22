<template>
  <div style="max-width: 760px">
    <div class="kp-card overflow-hidden q-mb-md">
      <div class="kp-section-head">
        <div>Administrator logins</div>
        <q-btn
          unelevated
          no-caps
          dense
          class="kp-btn-soft"
          label="+ Invite admin"
          @click="inviteOpen = true"
        />
      </div>
      <div class="kp-tablescroll">
        <div class="kp-admintbl kp-admintbl--head">
          <div>Name</div>
          <div>Role</div>
          <div>Last active</div>
          <div class="text-right">MFA</div>
        </div>
        <div v-for="a in data.admins" :key="a.email" class="kp-admintbl">
          <div class="row items-center no-wrap" style="gap: 10px">
            <span class="kp-admin-avatar">{{ initials(a.name) }}</span>
            <div>
              <div class="text-weight-medium">{{ a.name }}</div>
              <div style="font-size: 10.5px; color: var(--kp-faint)">{{ a.email }}</div>
            </div>
          </div>
          <div style="font-size: 12px; color: var(--kp-ink-2)">{{ a.role }}</div>
          <div class="kp-mono" style="font-size: 12px; color: var(--kp-muted)">{{ a.last }}</div>
          <div
            class="text-right"
            style="font-size: 11.5px; font-weight: 500"
            :style="{ color: a.mfa ? 'var(--kp-green)' : 'var(--kp-red)' }"
          >
            {{ a.mfa ? 'On' : 'Off' }}
          </div>
        </div>
      </div>
    </div>

    <div class="kp-card q-pa-lg">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 6px">
        Roles &amp; permissions
      </div>
      <div style="font-size: 12px; color: var(--kp-muted); line-height: 1.6">
        Owners manage billing, admins and all hardware. Administrators manage bookings, users, locks
        and gateways. Operators can view and issue credentials but cannot change hardware or sync
        settings. Hosts have a separate, simplified login scoped to their own bookings.
      </div>
    </div>

    <InviteAdminDialog v-model="inviteOpen" />
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { useDataStore } from '@/stores/data';
import { initials } from '@/utils/format';
import InviteAdminDialog from '@/components/InviteAdminDialog.vue';

const data = useDataStore();
const inviteOpen = ref(false);
</script>

<style scoped lang="scss">
.kp-admintbl {
  display: grid;
  grid-template-columns: 1.6fr 1fr 1fr 0.8fr;
  padding: 12px 18px;
  align-items: center;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-admintbl--head {
  background: var(--kp-surface-2);
  border-bottom: 1px solid var(--kp-line-2);
  padding: 9px 18px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--kp-muted);
  text-transform: uppercase;
}
.kp-admin-avatar {
  width: 28px;
  height: 28px;
  flex: none;
  border-radius: 50%;
  background: #f0ebe1;
  color: #8a7f6b;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 600;
}
.kp-btn-soft {
  border: 1px solid var(--kp-accent-border);
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
  font-size: 11.5px;
}
@media (max-width: 640px) {
  .kp-tablescroll {
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
  }
  .kp-admintbl {
    min-width: 520px;
  }
}
</style>
