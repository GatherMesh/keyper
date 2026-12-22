import { defineCapacitorConfig } from '@quasar/app-vite/capacitor';

// OTA=1 in the root .env links the Capgo updater; see quasar.config.ts.
const ota = process.env.OTA === '1';

export default defineCapacitorConfig({
  appId: 'com.gathermesh.keyper',
  appName: 'Keyper',
  includePlugins: [
    '@capacitor-community/bluetooth-le',
    '@capacitor/app',
    '@capacitor/splash-screen',
    ...(ota ? ['@capgo/capacitor-updater'] : []),
  ],
});
