import { collection, getDocs, writeBatch } from 'firebase/firestore';
import { db, orgRef } from './firebase';

/** Firestore caps a write batch at 500 operations. */
const BATCH_LIMIT = 500;

/**
 * Delete every document in the `logs` collection. Used by the dev-only
 * "Clear Logs" action. Chunks deletes into 500-op batches to respect
 * Firestore's per-batch limit.
 *
 * @returns the number of log documents deleted.
 */
export async function clearLogs(): Promise<number> {
  const snap = await getDocs(collection(orgRef(), 'logs'));
  const docs = snap.docs;

  for (let i = 0; i < docs.length; i += BATCH_LIMIT) {
    const batch = writeBatch(db);
    docs.slice(i, i + BATCH_LIMIT).forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }

  return docs.length;
}
