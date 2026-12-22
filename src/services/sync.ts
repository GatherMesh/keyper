import { setDoc } from 'firebase/firestore';
import { syncConfigRef } from './org';
import type { SyncConfig } from '@/data/access-control';

/** Persist user-editable Venue360 sync settings to the `config/sync` doc. */
export async function updateSyncConfig(patch: Partial<SyncConfig>): Promise<void> {
  await setDoc(syncConfigRef(), patch, { merge: true });
}
