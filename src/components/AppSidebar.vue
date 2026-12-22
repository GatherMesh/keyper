<template>
  <div class="kp-side column no-wrap">
    <!-- Brand -->
    <div class="kp-side__brand row items-center no-wrap">
      <div class="kp-side__logo">◆</div>
      <div style="line-height: 1.15">
        <div class="kp-side__org">{{ ui.org }}</div>
        <div class="kp-side__tag kp-mono">ACCESS CONTROL</div>
      </div>
    </div>

    <!-- Nav -->
    <q-scroll-area class="col">
      <nav class="q-pa-sm">
        <div v-for="grp in nav" :key="grp.label" class="q-mb-md">
          <div class="kp-side__grouplabel">{{ grp.label }}</div>
          <div
            v-for="it in grp.items.filter((i) => !(native && i.soon))"
            :key="it.key"
            class="kp-navitem row items-center no-wrap"
            :class="{ 'kp-navitem--active': it.key === activeGroup, 'kp-navitem--soon': it.soon }"
            @click="it.soon ? undefined : go(it.to)"
          >
            <q-icon :name="it.icon" size="17px" class="kp-navitem__icon" />
            <span class="col">{{ it.label }}</span>
            <span v-if="it.soon" class="kp-navitem__soon">Coming Soon</span>
            <span v-else-if="it.count != null" class="kp-mono kp-navitem__count">{{
              it.count
            }}</span>
          </div>
        </div>
      </nav>
    </q-scroll-area>

    <!-- Account + sign out -->
    <div class="kp-side__foot">
      <div class="kp-rolecard row items-center no-wrap">
        <span class="kp-dot" style="background: var(--kp-accent)" />
        <div class="col" style="min-width: 0; line-height: 1.2">
          <div class="kp-rolecard__name ellipsis">{{ displayName }}</div>
          <div class="kp-rolecard__sub">Administrator</div>
        </div>
      </div>
      <div class="kp-signout row items-center no-wrap" @click="signOut">
        <q-icon name="logout" size="15px" />
        <span class="col">Sign out</span>
      </div>
      <div class="kp-side__version kp-mono">v{{ version }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { Capacitor } from '@capacitor/core';
import { Platform, Screen } from 'quasar';
import { useRoute, useRouter } from 'vue-router';
import { useUiStore } from '@/stores/ui';
import { useDataStore } from '@/stores/data';
import { useAuthStore } from '@/stores/auth';

const version = import.meta.env.APP_VERSION;
const ui = useUiStore();
const data = useDataStore();
const auth = useAuthStore();
const route = useRoute();
const router = useRouter();

// Prefer the signed-in admin's Firestore profile (matched by uid), falling back
// to the Firebase display name, then their email.
const displayName = computed(() => {
  const me = data.admins.find((a) => a.id === auth.uid);
  return me?.name || auth.displayName || auth.email || 'Administrator';
});

async function signOut() {
  await auth.logout();
}

interface NavItem {
  key: string;
  icon: string;
  label: string;
  to: string;
  count: number | null;
  soon?: boolean;
}

// Store review (App Store 2.1) rejects visible placeholder features, so the
// native app hides "Coming Soon" items; the web portal still shows them.
const native = Capacitor.isNativePlatform();

const nav = computed((): { label: string; items: NavItem[] }[] => [
  {
    label: 'Operations',
    items: [
      {
        key: 'overview',
        icon: 'dashboard',
        label: 'Overview',
        to: 'overview',
        count: null as number | null,
        soon: true,
      },
      {
        key: 'bookings',
        icon: 'event_note',
        label: 'Bookings',
        to: 'bookings',
        count: null,
        soon: true,
      },
      {
        key: 'codes',
        icon: 'pin',
        label: 'Access Codes',
        to: 'codes',
        count: data.accessCodes.length,
      },
      {
        key: 'cards',
        icon: 'badge',
        label: 'Cards',
        to: 'cards',
        count: data.accessCards.length,
      },
      {
        key: 'hours',
        icon: 'schedule',
        label: 'Access Hours',
        to: 'hours',
        count: null,
        soon: true,
      },
      {
        key: 'passage',
        icon: 'meeting_room',
        label: 'Passage Mode',
        to: 'passage',
        count: null,
      },
      { key: 'logs', icon: 'receipt_long', label: 'Logs', to: 'logs', count: null },
    ],
  },
  {
    label: 'Hardware',
    items: [
      { key: 'locks', icon: 'lock', label: 'Locks', to: 'locks', count: data.locks.filter((l) => l.adopted !== false).length },
      // BLE discovery only works on a native (Capacitor) build, so hide it on web.
      ...(Platform.is.capacitor
        ? [
            {
              key: 'nearby',
              icon: 'bluetooth_searching',
              label: 'Nearby',
              to: 'nearby',
              count: null as number | null,
            },
          ]
        : []),
      {
        key: 'gateways',
        icon: 'router',
        label: 'Gateways',
        to: 'gateways',
        count: data.gateways.length,
      },
      { key: 'zones', icon: 'grid_view', label: 'Zones', to: 'zones', count: null, soon: true },
      {
        key: 'wifi',
        icon: 'wifi',
        label: 'WiFi',
        to: 'wifi',
        count: data.wifiNetworks.length,
      },
    ],
  },
  {
    label: 'System',
    items: [
      { key: 'sync', icon: 'sync', label: 'Venue360 Sync', to: 'sync', count: null, soon: true },
      { key: 'admins', icon: 'shield', label: 'Admins', to: 'admins', count: null, soon: true },
      { key: 'api', icon: 'vpn_key', label: 'API Keys', to: 'api', count: data.apiKeys.length },
      { key: 'settings', icon: 'settings', label: 'Settings', to: 'settings', count: null },
    ],
  },
]);

// Map detail routes back to their nav group.
const groupOf: Record<string, string> = {
  overview: 'overview',
  bookings: 'bookings',
  booking: 'bookings',
  user: 'bookings',
  codes: 'codes',
  cards: 'cards',
  hours: 'hours',
  logs: 'logs',
  locks: 'locks',
  lock: 'locks',
  nearby: 'nearby',
  gateways: 'gateways',
  gateway: 'gateways',
  zones: 'zones',
  zone: 'zones',
  wifi: 'wifi',
  sync: 'sync',
  admins: 'admins',
  api: 'api',
  settings: 'settings',
};
const activeGroup = computed(() => groupOf[(route.name as string) ?? ''] ?? '');

function go(name: string) {
  void router.push({ name });
  // Only dismiss the drawer when it's an overlay (below the drawer breakpoint).
  // Above it the drawer is pinned via `show-if-above`, so closing it here would
  // wrongly collapse the persistent desktop sidebar on every nav click.
  if (Screen.width <= 1023) ui.drawerOpen = false;
}
</script>

<style scoped lang="scss">
.kp-side {
  height: 100%;
  background: var(--kp-sidebar);
  color: var(--kp-side-text);
  font-size: 13px;
}
.kp-side__brand {
  gap: 11px;
  // Push the brand below the status bar; the dark sidebar fills the inset.
  padding: calc(18px + var(--kp-safe-top)) 18px 18px;
  border-bottom: 1px solid var(--kp-side-line);
}
.kp-side__logo {
  width: 30px;
  height: 30px;
  flex: none;
  border-radius: 7px;
  background: var(--kp-accent);
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  font-weight: 700;
  font-size: 15px;
}
.kp-side__org {
  color: #f5f2ec;
  font-weight: 600;
  font-size: 13.5px;
  letter-spacing: -0.1px;
}
.kp-side__tag {
  color: var(--kp-side-faint);
  font-size: 10.5px;
  letter-spacing: 0.3px;
}
.kp-side__grouplabel {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 1px;
  color: #6b655c;
  text-transform: uppercase;
  padding: 0 10px 8px;
}
.kp-navitem {
  gap: 11px;
  padding: 8px 10px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 12.5px;
  margin-bottom: 1px;
  color: var(--kp-side-text);
  transition: background 0.12s;
  &:hover {
    background: var(--kp-side-hover);
    color: #e8e3da;
  }
}
.kp-navitem__icon {
  width: 18px;
}
.kp-navitem__count {
  font-size: 10.5px;
  color: var(--kp-side-faint);
}
.kp-navitem--soon {
  opacity: 0.45;
  cursor: default;
  &:hover {
    background: transparent;
    color: var(--kp-side-text);
  }
}
.kp-navitem__soon {
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.4px;
  text-transform: uppercase;
  color: var(--kp-side-faint);
  border: 1px solid var(--kp-side-line);
  border-radius: 4px;
  padding: 2px 5px;
  white-space: nowrap;
}
.kp-navitem--active {
  background: var(--kp-accent);
  color: #fff;
  font-weight: 500;
  &:hover {
    background: var(--kp-accent);
    color: #fff;
  }
  .kp-navitem__count {
    color: rgba(255, 255, 255, 0.75);
  }
}
.kp-side__foot {
  padding: 12px;
  // Clear the home indicator at the bottom of the drawer.
  padding-bottom: calc(12px + var(--kp-safe-bottom));
  border-top: 1px solid var(--kp-side-line);
}
.kp-side__version {
  margin-top: 8px;
  padding: 0 10px;
  font-size: 10px;
  color: var(--kp-side-faint);
}
.kp-rolecard {
  gap: 10px;
  padding: 9px 10px;
  border-radius: 8px;
  cursor: pointer;
  background: var(--kp-side-hover);
  &:hover {
    background: #363229;
  }
}
.kp-rolecard__name {
  color: #e8e3da;
  font-size: 12px;
  font-weight: 500;
}
.kp-rolecard__sub {
  color: var(--kp-side-faint);
  font-size: 10px;
}
.kp-signout {
  gap: 10px;
  margin-top: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 12px;
  color: var(--kp-side-faint);
  transition: background 0.12s;
  &:hover {
    background: var(--kp-side-hover);
    color: #e8e3da;
  }
}
</style>
