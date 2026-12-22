import { request } from './http';

type Account = { uid: string; email: string; displayName: string | null };
export type User = Account & { isAnonymous: false; getIdToken: (refresh?: boolean) => Promise<string> };
type Auth = { currentUser: User | null; secondary?: boolean };
const auth: Auth = { currentUser: null };
const listeners = new Set<(user: User | null) => void>();
let loaded: Promise<void> | undefined;

function user(account: Account): User {
  return { ...account, isAnonymous: false, getIdToken: () => Promise.resolve('') };
}
function publish(account: Account | null) {
  auth.currentUser = account ? user(account) : null;
  listeners.forEach((listener) => listener(auth.currentUser));
}
function load() {
  loaded ??= request<{ user: Account | null }>('auth/session').then(({ user: account }) => {
    publish(account);
  }).catch((error) => {
    console.error('Could not restore session', error);
    publish(null);
  });
  return loaded;
}
export function getAuth() { return auth; }
export function initializeAuth() { return { currentUser: null, secondary: true } as Auth; }
export const inMemoryPersistence = {};
export function connectAuthEmulator() { /* local transport is same-origin */ }
export function onAuthStateChanged(instance: Auth, callback: (value: User | null) => void) {
  listeners.add(callback);
  if (loaded) void loaded.then(() => { if (listeners.has(callback)) callback(instance.currentUser); });
  else void load();
  return () => listeners.delete(callback);
}
export async function signInWithEmailAndPassword(instance: Auth, email: string, password: string) {
  const account = await request<Account>('auth/login', { email, password });
  instance.currentUser = user(account);
  publish(account);
  return { user: instance.currentUser };
}
export async function createUserWithEmailAndPassword(instance: Auth, email: string, password: string) {
  const account = await request<Account>(instance.secondary ? 'auth/invite' : 'auth/register', { email, password });
  const value = user(account);
  instance.currentUser = value;
  if (!instance.secondary) publish(account);
  return { user: value };
}
export async function updateProfile(value: User, profile: { displayName: string }) {
  await request('auth/profile', { uid: value.uid, ...profile });
  value.displayName = profile.displayName;
  if (auth.currentUser?.uid === value.uid) auth.currentUser.displayName = profile.displayName;
}
export async function signOut() {
  await request('auth/logout');
  publish(null);
}
export const EmailAuthProvider = { credential: (email: string, password: string) => ({ email, password }) };
export async function reauthenticateWithCredential(_user: User, credential: { email: string; password: string }) {
  await request('auth/reauth', credential);
}
