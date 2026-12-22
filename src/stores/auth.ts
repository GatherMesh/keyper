import { defineStore } from 'pinia';
import { ref, computed, watch } from 'vue';
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  updateProfile,
  type User,
} from 'firebase/auth';
import { collection, doc, onSnapshot } from 'firebase/firestore';
import { db, setOrgId } from '@/services/firebase';
import { useDataStore } from './data';
import type { Admin } from '@/data/access-control';
import type { OrgDoc } from '@/services/org';

/**
 * Admin authentication. Firestore rules only require *a* signed-in user, so the
 * boot file keeps an anonymous session alive for transport (see boot/vuefire).
 * A real admin signs in with email/password over the top — `isLoggedIn` is true
 * only for that non-anonymous session, which is what gates the app UI.
 */
export const useAuthStore = defineStore('auth', () => {
  const user = ref<User | null>(null);
  // Flips once Firebase has resolved the initial auth state (persisted or not),
  // so the UI can hold a spinner instead of flashing the login screen.
  const ready = ref(false);
  // The signed-in admin's profile (admins/{uid}) — carries the tenant (`orgId`)
  // that every Firestore read/write is scoped to. `profileLoaded` flips once the
  // first snapshot lands so the gate can tell "loading" from "no profile yet"
  // (a fresh account that still has to create its org).
  const profile = ref<Admin | null>(null);
  const profileLoaded = ref(false);
  let unsubProfile: (() => void) | null = null;
  // Platform admins (console-set `platformAdmin` flag) can switch into any org:
  // `orgs` streams the tenant list, `activeOrg` overrides the profile's own org.
  const orgs = ref<Array<OrgDoc & { id: string }>>([]);
  const activeOrg = ref('');
  let unsubOrgs: (() => void) | null = null;

  let started = false;
  function init() {
    if (started) return;
    started = true;
    onAuthStateChanged(getAuth(), (u) => {
      user.value = u;
      ready.value = true;
      unsubProfile?.();
      unsubProfile = null;
      unsubOrgs?.();
      unsubOrgs = null;
      orgs.value = [];
      activeOrg.value = '';
      profile.value = null;
      profileLoaded.value = false;
      setOrgId('');
      if (!u || u.isAnonymous) return;
      unsubProfile = onSnapshot(doc(db, 'admins', u.uid), (snap) => {
        const p = snap.exists() ? (snap.data() as Admin) : null;
        profile.value = p;
        profileLoaded.value = true;
        if (p?.platformAdmin && !unsubOrgs) {
          unsubOrgs = onSnapshot(collection(db, 'orgs'), (s) => {
            orgs.value = s.docs.map((d) => ({ id: d.id, ...(d.data() as OrgDoc) }));
          });
        }
      });
    });
  }

  /** A real admin (email/password) is signed in — anonymous sessions don't count. */
  const isLoggedIn = computed(() => !!user.value && !user.value.isAnonymous);
  const uid = computed(() => user.value?.uid ?? null);
  const email = computed(() => user.value?.email ?? '');
  const displayName = computed(() => user.value?.displayName ?? '');
  const isPlatformAdmin = computed(() => profile.value?.platformAdmin === true);
  /** The active tenant: the platform admin's pick, else the profile's own org
   *  ('' until the profile loads). Mirrored into the services layer. */
  const orgId = computed(() =>
    isPlatformAdmin.value && activeOrg.value ? activeOrg.value : (profile.value?.orgId ?? ''),
  );
  watch(orgId, (id) => setOrgId(id), { immediate: true });

  function switchOrg(id: string) {
    activeOrg.value = id;
  }

  async function login(em: string, pw: string): Promise<void> {
    await signInWithEmailAndPassword(getAuth(), em.trim(), pw);
  }

  async function logout(): Promise<void> {
    // Tear down the admin-only Firestore streams BEFORE dropping the session, so
    // they unsubscribe while the token is still valid. Otherwise they outlive the
    // admin token and the server rejects them with permission-denied — and a
    // denied listener dies permanently rather than recovering on the next login.
    // onAuthStateChanged (boot file) re-signs in anonymously afterwards, so the
    // login screen still has a session to read org/bootstrap state.
    useDataStore().stopPrivate();
    await signOut(getAuth());
  }

  /** Create an admin account (tenant sign-up); signs in as the new user. */
  async function createAccount(em: string, pw: string, name: string): Promise<User> {
    const cred = await createUserWithEmailAndPassword(getAuth(), em.trim(), pw);
    const full = name.trim();
    if (full) await updateProfile(cred.user, { displayName: full });
    return cred.user;
  }

  return {
    user,
    ready,
    profile,
    profileLoaded,
    orgId,
    isPlatformAdmin,
    orgs,
    switchOrg,
    isLoggedIn,
    uid,
    email,
    displayName,
    init,
    login,
    logout,
    createAccount,
  };
});
