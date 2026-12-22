import type { RouteRecordRaw } from 'vue-router';

const routes: RouteRecordRaw[] = [
  {
    path: '/',
    component: () => import('@/layouts/MainLayout.vue'),
    children: [
      { path: '', redirect: '/locks' },
      { path: 'overview', name: 'overview', component: () => import('@/pages/OverviewPage.vue') },
      { path: 'bookings', name: 'bookings', component: () => import('@/pages/BookingsPage.vue') },
      {
        path: 'bookings/:id',
        name: 'booking',
        component: () => import('@/pages/BookingDetailPage.vue'),
      },
      { path: 'users/:id', name: 'user', component: () => import('@/pages/UserDetailPage.vue') },
      { path: 'codes', name: 'codes', component: () => import('@/pages/AccessCodesPage.vue') },
      { path: 'cards', name: 'cards', component: () => import('@/pages/AccessCardsPage.vue') },
      { path: 'hours', name: 'hours', component: () => import('@/pages/AccessHoursPage.vue') },
      { path: 'passage', name: 'passage', component: () => import('@/pages/PassageModePage.vue') },
      { path: 'logs', name: 'logs', component: () => import('@/pages/LogsPage.vue') },
      { path: 'locks', name: 'locks', component: () => import('@/pages/LocksPage.vue') },
      { path: 'locks/:id', name: 'lock', component: () => import('@/pages/LockDetailPage.vue') },
      // Capacitor-only BLE discovery; the nav entry is hidden off-device, but the
      // route is harmless to register everywhere.
      { path: 'nearby', name: 'nearby', component: () => import('@/pages/NearbyLocksPage.vue') },
      { path: 'gateways', name: 'gateways', component: () => import('@/pages/GatewaysPage.vue') },
      {
        path: 'gateways/:id',
        name: 'gateway',
        component: () => import('@/pages/GatewayDetailPage.vue'),
      },
      { path: 'zones', name: 'zones', component: () => import('@/pages/ZonesPage.vue') },
      { path: 'zones/:id', name: 'zone', component: () => import('@/pages/ZoneDetailPage.vue') },
      { path: 'wifi', name: 'wifi', component: () => import('@/pages/WifiPage.vue') },
      { path: 'sync', name: 'sync', component: () => import('@/pages/SyncPage.vue') },
      { path: 'admins', name: 'admins', component: () => import('@/pages/AdminsPage.vue') },
      { path: 'api', name: 'api', component: () => import('@/pages/ApiKeysPage.vue') },
      { path: 'settings', name: 'settings', component: () => import('@/pages/SettingsPage.vue') },
    ],
  },

  {
    path: '/:catchAll(.*)*',
    component: () => import('@/pages/ErrorNotFound.vue'),
  },
];

export default routes;
