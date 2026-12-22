import { setDoc } from 'firebase/firestore';
import { gatewayConfigRef } from './org';
import type { GatewayConfig } from '@/data/access-control';

/** Persist fleet-wide gateway loop-timing settings to the `config/gateway` doc. */
export async function updateGatewayConfig(patch: Partial<GatewayConfig>): Promise<void> {
  await setDoc(gatewayConfigRef(), patch, { merge: true });
}
