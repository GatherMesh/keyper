<template>
  <div class="kp-topbar row items-center no-wrap">
    <!-- Hamburger — only shown below the drawer breakpoint -->
    <q-btn
      flat
      dense
      round
      icon="menu"
      class="kp-topbar__menu"
      aria-label="Menu"
      @click="ui.toggleDrawer()"
    />

    <!-- Crumb + title -->
    <div class="col" style="min-width: 0">
      <div class="kp-topbar__crumb kp-mono">{{ crumb }}</div>
      <div class="kp-topbar__title">{{ title }}</div>
    </div>

    <!-- Search -->
    <div class="kp-search" ref="searchRef">
      <div class="kp-search__field row items-center no-wrap">
        <q-icon name="search" size="16px" style="color: var(--kp-faint)" />
        <input
          v-model="query"
          class="kp-search__input col"
          placeholder="Search bookings, users, locks, codes…"
          @focus="open = true"
        />
        <q-icon
          v-if="query"
          name="close"
          size="15px"
          class="cursor-pointer"
          style="color: var(--kp-faint)"
          @click="query = ''"
        />
      </div>

      <div v-if="open && query && results.length" class="kp-search__menu">
        <div
          v-for="r in results"
          :key="r.kind + r.label"
          class="kp-search__item row items-center no-wrap"
          @click="select(r)"
        >
          <q-icon :name="r.icon" size="14px" class="kp-search__icon" />
          <div class="col" style="min-width: 0">
            <div class="kp-search__label">{{ r.label }}</div>
            <div class="kp-search__sub">{{ r.sub }}</div>
          </div>
          <span class="kp-search__kind">{{ r.kind }}</span>
        </div>
      </div>
      <div v-else-if="open && query" class="kp-search__menu kp-search__empty">
        No matches for “{{ query }}”
      </div>
    </div>

    <!-- Org switcher (platform admins only) -->
    <q-select
      v-if="auth.isPlatformAdmin"
      :model-value="auth.orgId"
      :options="auth.orgs.map((o) => ({ label: o.name || o.id, value: o.id }))"
      emit-value
      map-options
      dense
      outlined
      options-dense
      class="kp-orgswitch q-mr-md"
      @update:model-value="auth.switchOrg"
    />

    <!-- Gateways online -->
    <div
      class="kp-gwstatus row items-center no-wrap cursor-pointer"
      @click="router.push({ name: 'gateways' })"
    >
      <span class="kp-dot" style="background: var(--kp-green)" />
      <span class="kp-gwstatus__full">{{ gatewaysOnline }}/{{ gatewaysTotal }} gateways online</span>
      <span class="kp-gwstatus__short">{{ gatewaysOnline }}/{{ gatewaysTotal }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { onClickOutside } from '@vueuse/core';
import { useRoute, useRouter } from 'vue-router';
import { useDataStore } from '@/stores/data';
import { useUiStore } from '@/stores/ui';
import { useAuthStore } from '@/stores/auth';

const route = useRoute();
const router = useRouter();
const data = useDataStore();
const ui = useUiStore();
const auth = useAuthStore();

const query = ref('');
const open = ref(false);
const searchRef = ref<HTMLElement | null>(null);
onClickOutside(searchRef, () => (open.value = false));

const titles: Record<string, [string, string]> = {
  overview: ['Operations', 'Overview'],
  bookings: ['Operations', 'Bookings'],
  booking: ['Operations', 'Booking detail'],
  user: ['Operations', 'User detail'],
  codes: ['Operations', 'Access codes'],
  cards: ['Operations', 'Cards'],
  logs: ['Operations', 'Access logs'],
  locks: ['Hardware', 'Locks'],
  lock: ['Hardware', 'Lock detail'],
  gateways: ['Hardware', 'Gateways'],
  gateway: ['Hardware', 'Gateway detail'],
  zones: ['Hardware', 'Zones'],
  zone: ['Hardware', 'Zone detail'],
  sync: ['System', 'Venue360 Sync'],
  admins: ['System', 'Admins'],
  api: ['System', 'API Keys'],
};
const crumb = computed(() => titles[(route.name as string) ?? '']?.[0] ?? '');
const title = computed(() => titles[(route.name as string) ?? '']?.[1] ?? '');

const gatewaysOnline = computed(() => data.gateways.filter((g) => g.status === 'online').length);
const gatewaysTotal = computed(() => data.gateways.length);

interface Result {
  icon: string;
  label: string;
  sub: string;
  kind: string;
  to: { name: string; params?: Record<string, string> };
}

const results = computed<Result[]>(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return [];
  const out: Result[] = [];
  data.users.forEach((u) => {
    if (u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q) || u.code.includes(q))
      out.push({
        icon: 'person',
        label: u.name,
        sub: `${u.role} · code ${u.code}`,
        kind: 'user',
        to: { name: 'user', params: { id: u.id } },
      });
  });
  data.bookings.forEach((b) => {
    if (b.name.toLowerCase().includes(q) || b.org.toLowerCase().includes(q))
      out.push({
        icon: 'event_note',
        label: b.name,
        sub: b.org,
        kind: 'booking',
        to: { name: 'booking', params: { id: b.id } },
      });
  });
  data.locks.forEach((l) => {
    if (l.name.toLowerCase().includes(q) || l.mac.toLowerCase().includes(q))
      out.push({
        icon: 'lock',
        label: l.name,
        sub: `${l.zone} · ${l.gateway}`,
        kind: 'lock',
        to: { name: 'lock', params: { id: l.id } },
      });
  });
  data.zones.forEach((z) => {
    if (z.name.toLowerCase().includes(q))
      out.push({
        icon: 'grid_view',
        label: z.name,
        sub: z.type,
        kind: 'zone',
        to: { name: 'zone', params: { id: z.id } },
      });
  });
  return out.slice(0, 8);
});

function select(r: Result) {
  open.value = false;
  query.value = '';
  void router.push(r.to);
}
</script>

<style scoped lang="scss">
.kp-topbar {
  height: 56px;
  gap: 16px;
  padding: 0 22px;
  background: #fbfaf7;
  border-bottom: 1px solid var(--kp-line);
}
.kp-topbar__menu {
  display: none;
  flex: none;
  margin-left: -8px;
  color: var(--kp-ink-2);
}
// Compact label shown only when the gateway pill collapses on phones
.kp-gwstatus__short {
  display: none;
}
.kp-topbar__crumb {
  font-size: 11px;
  color: var(--kp-faint);
  letter-spacing: 0.3px;
}
.kp-topbar__title {
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.2px;
  color: var(--kp-ink);
}
.kp-search {
  position: relative;
  width: 280px;
}
.kp-search__field {
  gap: 8px;
  background: #fff;
  border: 1px solid var(--kp-line);
  border-radius: 8px;
  padding: 7px 11px;
}
.kp-search__input {
  border: none;
  outline: none;
  background: transparent;
  font-family: 'IBM Plex Sans', sans-serif;
  font-size: 12.5px;
  color: var(--kp-ink);
  min-width: 0;
}
.kp-search__menu {
  position: absolute;
  top: 42px;
  left: 0;
  right: 0;
  background: #fff;
  border: 1px solid var(--kp-line);
  border-radius: 10px;
  box-shadow: 0 8px 28px rgba(33, 31, 27, 0.14);
  overflow: hidden auto;
  z-index: 40;
  max-height: 340px;
}
.kp-search__empty {
  padding: 14px;
  font-size: 12px;
  color: var(--kp-faint);
}
.kp-search__item {
  gap: 10px;
  padding: 9px 13px;
  cursor: pointer;
  border-bottom: 1px solid var(--kp-line-3);
  &:hover {
    background: var(--kp-surface-2);
  }
}
.kp-search__icon {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: #f0ebe1;
  color: #8a7f6b;
}
.kp-search__label {
  font-size: 12.5px;
  font-weight: 500;
}
.kp-search__sub {
  font-size: 10.5px;
  color: var(--kp-faint);
}
.kp-search__kind {
  font-size: 9.5px;
  color: var(--kp-faint);
  text-transform: uppercase;
  letter-spacing: 0.5px;
}
.kp-orgswitch {
  min-width: 180px;
  font-size: 12px;
}
.kp-gwstatus {
  gap: 7px;
  padding: 6px 11px;
  background: var(--kp-accent-soft);
  border: 1px solid var(--kp-accent-border);
  border-radius: 8px;
  font-size: 11.5px;
  color: var(--kp-accent-deep);
  font-weight: 500;
  white-space: nowrap;
}

// ── Responsive ──────────────────────────────────────────────
// Below the drawer breakpoint, reveal the hamburger and tighten the bar.
@media (max-width: 1023px) {
  .kp-topbar__menu {
    display: inline-flex;
  }
}
// Tablet/narrow: the fixed-width search would crowd the title — let it shrink.
@media (max-width: 860px) {
  .kp-search {
    width: 200px;
  }
}
// Phone: drop the search field entirely and collapse the gateway pill to a count.
@media (max-width: 640px) {
  .kp-topbar {
    gap: 10px;
    padding: 0 14px;
  }
  .kp-search {
    display: none;
  }
  .kp-gwstatus__full {
    display: none;
  }
  .kp-gwstatus__short {
    display: inline;
  }
}
</style>
