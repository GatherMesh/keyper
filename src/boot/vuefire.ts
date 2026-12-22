import { defineBoot } from '#q-app';
import { VueFire, VueFireAuthWithDependencies } from 'vuefire';
import {
  indexedDBLocalPersistence,
  browserLocalPersistence,
  getAuth,
  connectAuthEmulator,
  signInAnonymously,
  onAuthStateChanged,
} from 'firebase/auth';
import { firebase, DEBUG, AUTH_EMULATOR_URL } from '@/services/firebase';

export default defineBoot(({ app }) => {
  app.use(VueFire, {
    firebaseApp: firebase,
    modules: [
      VueFireAuthWithDependencies({
        dependencies: {
          persistence: [indexedDBLocalPersistence, browserLocalPersistence],
        },
      }),
    ],
  });

  const auth = getAuth();
  if (DEBUG) connectAuthEmulator(auth, AUTH_EMULATOR_URL);

  // Keep a Firebase session alive at all times so Firestore (rules: signedIn)
  // stays reachable — a real admin signs in with email/password over the top
  // (see the auth store), and logging out falls back here to anonymous so the
  // login screen can still read org + bootstrap state.
  // `import.meta.env.SSR` is Vite-native and always defined — unlike `process`,
  // which isn't available in the browser at runtime.
  if (!import.meta.env.SSR) {
    onAuthStateChanged(auth, (user) => {
      if (!user) void signInAnonymously(auth);
    });
  }
});
