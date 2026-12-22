import { defineBoot } from '#q-app';
import { Capacitor } from '@capacitor/core';
import { CapacitorUpdater } from '@capgo/capacitor-updater';
import { terminate } from 'firebase/firestore';
import { db } from '@/services/firebase';

// Capgo OTA: tell the native shell the web bundle booted (else it rolls back),
// and apply downloaded bundles once the app has been backgrounded for a minute.
export default defineBoot(async () => {
  if (!Capacitor.isNativePlatform()) return;
  try {
    await CapacitorUpdater.setMultiDelay({
      delayConditions: [{ kind: 'background', value: '60000' }],
    });
    await CapacitorUpdater.notifyAppReady();
    void CapacitorUpdater.addListener('downloadComplete', (event) => {
      if (!event.bundle) return;
      // Close Firestore's IndexedDB handle before the reload swaps bundles.
      void terminate(db)
        .catch(() => undefined)
        .then(() => CapacitorUpdater.set({ id: event.bundle.id }))
        .then(() => window.location.reload());
    });
  } catch (err) {
    console.warn('Capgo init failed', err);
  }
});
