import { doc, updateDoc, arrayUnion, arrayRemove } from 'firebase/firestore';
import { orgRef } from './firebase';
import { provisionLockForZone, revokeLockForZone } from './provisioning';

/**
 * Add one or more locks to a zone's required-lock list, then grant every user
 * with access to the zone their credentials on the newly-added locks.
 */
export async function addLocksToZone(zoneId: string, lockIds: string[]): Promise<void> {
  if (!lockIds.length) return;
  await updateDoc(doc(orgRef(), 'zones', zoneId), { lockIds: arrayUnion(...lockIds) });
  for (const lockId of lockIds) await provisionLockForZone(zoneId, lockId);
}

/**
 * Remove a lock from a zone's required-lock list, then revoke the credentials
 * of users who reached it only through this zone.
 */
export async function removeLockFromZone(zoneId: string, lockId: string): Promise<void> {
  await revokeLockForZone(zoneId, lockId);
  await updateDoc(doc(orgRef(), 'zones', zoneId), { lockIds: arrayRemove(lockId) });
}
