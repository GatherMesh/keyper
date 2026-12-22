<template>
  <!-- BOOTING — auth state resolving, or session-backed bootstrap data loading -->
  <div v-if="booting" class="kp-fullcenter">
    <q-spinner color="primary" size="32px" />
  </div>

  <!-- NOT SIGNED IN — login, or tenant sign-up -->
  <template v-else-if="!auth.isLoggedIn">
    <AdminSetup v-if="showSetup" @login="showSetup = false" />
    <LoginScreen v-else @setup="showSetup = true" />
  </template>

  <!-- SIGNED IN, NO ORG — an account with no admin profile creates its organisation -->
  <AdminSetup v-else-if="!auth.orgId" />

  <!-- SIGNED IN — the app -->
  <template v-else>
    <q-layout view="lHh LpR fFf" class="kp-layout">
      <q-drawer
        v-model="ui.drawerOpen"
        show-if-above
        :width="230"
        :breakpoint="1023"
        class="kp-drawer"
      >
        <AppSidebar />
      </q-drawer>

      <q-header bordered class="kp-header">
        <AppTopbar />
      </q-header>

      <q-page-container>
        <q-page class="kp-page">
          <router-view />
        </q-page>
      </q-page-container>
    </q-layout>

    <!-- Global dialogs -->
    <AddUserDialog />

  </template>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import routes from '@/router/routes';
import { useUiStore } from '@/stores/ui';
import { useDataStore } from '@/stores/data';
import { useAuthStore } from '@/stores/auth';
import { prefetchAllCredentials } from '@/services/credentials-cache';
import AppSidebar from '@/components/AppSidebar.vue';
import AppTopbar from '@/components/AppTopbar.vue';
import AddUserDialog from '@/components/AddUserDialog.vue';
import AdminSetup from '@/components/AdminSetup.vue';
import LoginScreen from '@/components/LoginScreen.vue';

const ui = useUiStore();

// Pages are lazy route chunks, so the first visit to each pays a network fetch
// (~½ s). Warm them all in idle time once the app is up, so every first click
// is instant; later clicks were already cached.
onMounted(() => {
  const warm = () =>
    routes[0]?.children?.forEach((r) => {
      if (typeof r.component === 'function') void (r.component as () => Promise<unknown>)();
    });
  if ('requestIdleCallback' in window) requestIdleCallback(warm);
  else setTimeout(warm, 2000);
});
const data = useDataStore();
const auth = useAuthStore();

// Track the Firebase auth session (anonymous transport + real admin login).
auth.init();

// Login screen ⇄ tenant sign-up toggle (signed-out only).
const showSetup = ref(false);

// Stream the org's control-plane collections only once a real (non-anonymous)
// admin is signed in AND their profile has resolved an org — the inOrg()
// Firestore rules deny everything else, and a denied listener dies permanently
// rather than recovering on auth change. Torn down on logout / org loss.
// (The anonymous transport session reads nothing; it exists so the rules'
// `signedIn()` transport stays warm.)
watch(
  () => [auth.user, auth.orgId] as const,
  ([u, orgId]) => {
    data.init();
    // Any change re-binds from scratch — a platform admin switching org must
    // drop the old tenant's streams before attaching the new one's.
    data.stopPrivate();
    // No session, the anonymous fallback, or a profile without an org (sign-up
    // in progress): nothing to stream.
    if (!u || u.isAnonymous || !orgId) return;
    data.initPrivate();
    // Prefetch every lock's unlock credentials into the offline cache so the
    // Nearby screen can open locks with no network. Best-effort — a failure just
    // leaves any prior cache in place. See services/credentials-cache.ts.
    void prefetchAllCredentials().catch(() => {});
  },
  { immediate: true },
);

// Hold the spinner until auth has resolved AND, when signed in, the admin
// profile (→ org) and the org record have loaded.
const booting = computed(
  () =>
    !auth.ready ||
    (auth.isLoggedIn && (!auth.profileLoaded || (!!auth.orgId && !data.orgLoaded))),
);

// Hydrate the venue name from the org record (Firestore, not the
// reset-on-reload Pinia store).
watch(
  () => data.org,
  (org) => {
    if (org) ui.org = org;
  },
  { immediate: true },
);
</script>

<style scoped lang="scss">
.kp-drawer {
  background: var(--kp-sidebar);
  border-right: none;
}
.kp-header {
  background: #fbfaf7;
  color: var(--kp-ink);
  // Let the header background fill the status-bar area; content sits below it.
  padding-top: var(--kp-safe-top);
}
.kp-page {
  background: var(--kp-bg);
  padding: 22px;
  // Keep page content clear of the home indicator / bottom inset.
  padding-bottom: calc(22px + var(--kp-safe-bottom));
}
@media (max-width: 640px) {
  .kp-page {
    padding: 14px;
    padding-bottom: calc(14px + var(--kp-safe-bottom));
    // Backstop: clip any stray horizontal overflow so the whole page can't be
    // dragged sideways. `clip` (not `hidden`) avoids creating a scroll context,
    // so vertical scrolling and sticky positioning are untouched. Intentional
    // wide tables scroll inside their own `.kp-tablescroll` and are unaffected.
    overflow-x: clip;
  }
}
.kp-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 60vh;
}
.kp-fullcenter {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--kp-bg);
  padding: var(--kp-safe-top) var(--kp-safe-right) var(--kp-safe-bottom) var(--kp-safe-left);
}
</style>
