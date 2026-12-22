import { EmailAuthProvider, getAuth, reauthenticateWithCredential } from 'firebase/auth';
import { httpsCallable } from 'firebase/functions';
import { functions } from './firebase';
import { revokeAdmin } from './provisioning';
import { useAuthStore } from '@/stores/auth';
import { useDataStore } from '@/stores/data';

/**
 * Delete the signed-in admin's account. The server decides the scope (see
 * functions/src/account.ts): the last Owner takes the whole org with them,
 * anyone else just leaves it. Re-authenticates first — the callable insists on
 * a fresh sign-in, and a wrong password must fail before anything is touched.
 */
export async function deleteMyAccount(password: string, lastOwner: boolean): Promise<void> {
  const auth = useAuthStore();
  const user = getAuth().currentUser;
  if (!user?.email) throw new Error('Not signed in');
  await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
  await user.getIdToken(true);
  // The org lives on: take this admin's master code off its locks. (When the
  // org goes too there is nothing left to reconcile the revocation against.)
  const code = auth.profile?.code;
  if (!lastOwner && code) await revokeAdmin(user.uid, code);
  // Same ordering as logout: drop the admin streams while the token still works.
  useDataStore().stopPrivate();
  await httpsCallable(functions, 'deleteMyAccount')();
  await auth.logout();
}
