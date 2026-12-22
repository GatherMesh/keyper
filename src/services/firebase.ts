import { initializeApp } from 'firebase/app';
import {
  doc,
  type DocumentReference,
  initializeFirestore,
  connectFirestoreEmulator,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';
import { getFunctions, connectFunctionsEmulator } from 'firebase/functions';
import firebaseSettings from '../../firebase.json';

/* Config */

// Set by the local dev script. Use a demo project with its own Auth session.
export const DEBUG = import.meta.env.KEYPER_EMULATORS;
const emulatorHost = '127.0.0.1';
const { auth, firestore, functions: functionsEmulator } = firebaseSettings.emulators;
const region = 'australia-southeast1';
const demoProject = 'demo-keyper';
const projectId = import.meta.env.KEYPER_FIREBASE_PROJECT;
const apiKey = import.meta.env.KEYPER_FIREBASE_API_KEY;
if (!DEBUG && !import.meta.env.KEYPER_RUST && (!projectId || !apiKey)) {
  throw new Error('Configure your Firebase web app or use npm run dev:local. See README.md.');
}
export const AUTH_EMULATOR_URL = `http://${emulatorHost}:${auth.port}`;
export const API_BASE = import.meta.env.KEYPER_RUST ? `${window.location.origin}/api` : DEBUG
  ? `http://${emulatorHost}:${functionsEmulator.port}/${demoProject}/${region}/api`
  : `https://${region}-${projectId}.cloudfunctions.net/api`;

const firebaseConfig = {
  apiKey,
  projectId,
  authDomain: `${projectId}.firebaseapp.com`,
  storageBucket: import.meta.env.KEYPER_FIREBASE_BUCKET || `${projectId}.firebasestorage.app`,
  appId: import.meta.env.KEYPER_FIREBASE_APP_ID,
};

/* Firebase */
export const firebase = initializeApp(
  import.meta.env.KEYPER_RUST
    ? { projectId: 'keyper-local' }
    : DEBUG
    ? { apiKey: demoProject, projectId: demoProject, storageBucket: `${demoProject}.appspot.com` }
    : firebaseConfig,
);

/* Auth */
// Initialised in the VueFire boot file (src/boot/vuefire.ts)

/* Firestore */
export const db = initializeFirestore(
  firebase,
  DEBUG ? {} : { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) },
);
if (DEBUG) connectFirestoreEmulator(db, emulatorHost, firestore.port);

/* Callable Cloud Functions — pinned to the deployment region (see functions/src/config.ts). */
export const functions = getFunctions(firebase, region);
if (DEBUG) connectFunctionsEmulator(functions, emulatorHost, functionsEmulator.port);

/* Tenant */
// Every tenant's data lives under orgs/{orgId}/…. The auth store sets this once
// the signed-in admin's profile (admins/{uid}.orgId) is known and clears it on
// logout; services address collections relative to it via `orgRef()`.
export let orgId = '';
export function setOrgId(id: string): void {
  orgId = id;
}
/** The current tenant's root document. Throws outside an org — a service must
 *  never silently read/write a shared root. */
export function orgRef(): DocumentReference {
  if (!orgId) throw new Error('no org selected');
  return doc(db, 'orgs', orgId);
}
