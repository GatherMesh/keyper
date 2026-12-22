import { collection, doc, setDoc, deleteDoc, Timestamp } from 'firebase/firestore';
import { orgRef } from './firebase';
import type { ApiKey } from '@/data/access-control';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Generate a cryptographically-random token of `len` base62 characters. */
function randomToken(len: number): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

/**
 * Mint a new API key. The full secret is generated client-side and returned
 * once so the caller can show/copy it; only the same value (plus a short
 * non-secret prefix for identification) is persisted — there is no separate
 * reveal endpoint, so the returned key is the only chance to copy it.
 */
export async function createApiKey(name: string): Promise<ApiKey> {
  const ref = doc(collection(orgRef(), 'apiKeys'));
  const key = `kpr_${randomToken(40)}`;
  const apiKey: ApiKey = {
    id: ref.id,
    name: name.trim() || 'Untitled key',
    key,
    prefix: key.slice(0, 11),
    created: 'Just now',
    createdAt: Timestamp.now(),
  };
  await setDoc(ref, apiKey);
  return apiKey;
}

/** Permanently revoke (delete) an API key. */
export async function deleteApiKey(id: string): Promise<void> {
  await deleteDoc(doc(orgRef(), 'apiKeys', id));
}
