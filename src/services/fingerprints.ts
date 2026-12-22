// ------------------------------------------------------------------
// Fingerprints — credentials enrolled AT a lock over BLE (see
// EnrollAtLockDialog). The `fingerprints/{id}` doc is the source of
// truth; the on-lock intent flows through the same provisioning
// primitives as codes/cards. Unlike those, a fingerprint's template
// physically lives in one lock's reader: single lockId, no editing —
// re-enrol to change anything. The reconciler emits no ensure op for it
// (no gateway can create a template) — it settles `actual` directly
// (see functions/src/reconcile.ts Diff.enrol).
// ------------------------------------------------------------------

import { collection, doc, setDoc, deleteDoc, Timestamp } from 'firebase/firestore';
import { orgRef } from './firebase';
import { provisionFingerprint, revokeFingerprint } from './provisioning';
import type { Fingerprint } from '@/data/access-control';

export interface FingerprintInput {
  name: string;
  /** Lock-assigned fingerprint number, as returned by TTLock.addFingerprint. */
  value: string;
  lockId: string;
  start?: string | null; // datetime-local, e.g. "2026-07-01T00:00"
  end?: string | null;
}

/** Record an enrolled fingerprint and write its desired grant on the lock. */
export async function createFingerprint(input: FingerprintInput): Promise<Fingerprint> {
  const ref = doc(collection(orgRef(), 'fingerprints'));
  const fp: Fingerprint = {
    id: ref.id,
    name: input.name.trim() || `Fingerprint ${input.value}`,
    value: input.value,
    lockId: input.lockId,
    start: input.start ?? null,
    end: input.end ?? null,
    rev: 0,
    createdAt: Timestamp.now(),
  };
  await setDoc(ref, fp);
  await provisionFingerprint(fp);
  return fp;
}

/** Revoke a fingerprint from its lock and delete the document. */
export async function deleteFingerprint(fp: Fingerprint): Promise<void> {
  await revokeFingerprint(fp);
  await deleteDoc(doc(orgRef(), 'fingerprints', fp.id));
}
