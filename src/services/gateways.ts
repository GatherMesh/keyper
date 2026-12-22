import { doc, deleteDoc, updateDoc, deleteField, arrayUnion } from 'firebase/firestore';
import { orgRef } from './firebase';
import type { GatewayOpAction, GatewaySettings } from '@/data/access-control';

/** Editable configuration fields on a gateway (runtime fields like status/rssi/uptime are not user-set). */
export type GatewayEdits = {
  name: string;
  settings?: GatewaySettings;
};

/** Update a gateway's configurable details (name, per-device settings). */
export async function updateGateway(gatewayId: string, edits: GatewayEdits): Promise<void> {
  await updateDoc(doc(orgRef(), 'gateways', gatewayId), {
    ...edits,
    ...(edits.settings ? { pendingOps: arrayUnion('check_config') } : {}),
  });
}

/**
 * Queue an op for the gateway itself (reboot / check_config). The backend hands
 * it out in the gateway's next /jobs poll (~its poll interval) and clears it on
 * delivery; while it's still on `pendingOps` the op hasn't been picked up yet.
 */
export async function queueGatewayOp(gatewayId: string, action: GatewayOpAction): Promise<void> {
  await updateDoc(doc(orgRef(), 'gateways', gatewayId), { pendingOps: arrayUnion(action) });
}

/** Permanently delete a gateway. */
export async function deleteGateway(gatewayId: string): Promise<void> {
  await deleteDoc(doc(orgRef(), 'gateways', gatewayId));
}

/**
 * Pin a gateway to a firmware version (or clear the pin with `null`). The gateway
 * converges to it on its next OTA check — upgrade or rollback; clearing leaves it
 * on whatever it currently runs. `version` must be a version in the `firmware`
 * catalog for the gateway's board (see GET /firmware).
 */
export async function setGatewayFirmwareTarget(
  gatewayId: string,
  version: string | null,
): Promise<void> {
  await updateDoc(doc(orgRef(), 'gateways', gatewayId), {
    fwTarget: version ?? deleteField(),
  });
}

/** Apply the selected binding on the next gateway check-in. */
export async function setGatewayMqttKey(gatewayId: string, keyId: string | null): Promise<void> {
  await updateDoc(doc(orgRef(), 'gateways', gatewayId), {
    mqttApiKeyId: keyId ?? deleteField(),
    pendingOps: arrayUnion('check_config'),
  });
}
