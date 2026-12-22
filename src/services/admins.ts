import { collection, doc, serverTimestamp, setDoc, writeBatch } from 'firebase/firestore';
import { deleteApp, initializeApp } from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  initializeAuth,
  inMemoryPersistence,
  updateProfile,
} from 'firebase/auth';
import { db, firebase, DEBUG, AUTH_EMULATOR_URL, orgId as currentOrgId, setOrgId } from './firebase';
import { generateCode, provisionAdmin } from './provisioning';
import type { Admin } from '@/data/access-control';

export type AdminRole = 'Owner' | 'Administrator' | 'Operator';

/**
 * Create an administrator's Firestore profile, keyed by the Firebase Auth uid
 * so the signed-in user maps to their admin record, bound to the current org.
 * The password lives only in Firebase Auth (see the auth store) — never in
 * Firestore.
 */
function adminProfile(input: { uid: string; name: string; email: string; role?: AdminRole }, org: string): Admin & { id: string } {
  const role = input.role ?? 'Owner';
  return {
    id: input.uid,
    name: input.name.trim(),
    email: input.email.trim(),
    role,
    admin: true,
    superadmin: role === 'Owner',
    orgId: org,
    last: 'Just now',
    mfa: false,
    code: generateCode(6),
  };
}

export async function createAdmin(input: { uid: string; name: string; email: string; role?: AdminRole }): Promise<void> {
  const admin = adminProfile(input, currentOrgId);
  await setDoc(doc(db, 'admins', input.uid), admin);
  await provisionAdmin(input.uid, admin.code!);
}

/**
 * Tenant sign-up: a signed-in user with no admin profile creates a new org they
 * own and becomes its Owner. The rules allow exactly this pair of writes for a
 * newcomer (orgs create with ownerUid == uid, then their own admins/{uid}
 * pointing at it) and nothing else.
 */
export async function createOrg(input: { uid: string; name: string; email: string; orgName: string }): Promise<void> {
  const ref = doc(collection(db, 'orgs'));
  const organisation = {
    name: input.orgName.trim(),
    ownerUid: input.uid,
    // The venue's zone — the creator is assumed to be on site; editable in Settings.
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    createdAt: serverTimestamp(),
  };
  if (import.meta.env.KEYPER_RUST) {
    const admin = adminProfile({ ...input, role: 'Owner' }, ref.id);
    const batch = writeBatch(db);
    batch.set(ref, organisation);
    batch.set(doc(db, 'admins', input.uid), admin);
    await batch.commit();
    setOrgId(ref.id);
    await provisionAdmin(input.uid, admin.code!);
    return;
  }
  await setDoc(ref, organisation);
  // The auth store picks the org up from the profile snapshot a beat later;
  // set it now so createAdmin binds to it and can provision within it.
  setOrgId(ref.id);
  await createAdmin({ uid: input.uid, name: input.name, email: input.email, role: 'Owner' });
}

/**
 * Invite (create) a further administrator while the inviter stays signed in.
 *
 * There's no email infrastructure, so an "invite" mints the account directly:
 * the inviter picks a temporary password and hands it to the new admin out of
 * band. Creating a user on the default Auth instance would sign the inviter in
 * as the new account, so the user is minted on a throwaway secondary Firebase
 * app (in-memory persistence — nothing sticks) and the profile write happens
 * under the inviter's own session, which firestore.rules already allow.
 */
export async function inviteAdmin(input: {
  name: string;
  email: string;
  password: string;
  role: AdminRole;
}): Promise<void> {
  const secondary = initializeApp(firebase.options, 'admin-invite');
  try {
    const auth = initializeAuth(secondary, { persistence: inMemoryPersistence });
    if (DEBUG) connectAuthEmulator(auth, AUTH_EMULATOR_URL);
    const cred = await createUserWithEmailAndPassword(auth, input.email.trim(), input.password);
    const name = input.name.trim();
    if (name) await updateProfile(cred.user, { displayName: name });
    await createAdmin({ uid: cred.user.uid, name, email: input.email, role: input.role });
  } finally {
    await deleteApp(secondary);
  }
}
