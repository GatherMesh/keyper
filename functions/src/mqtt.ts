import { createHash } from 'node:crypto';
import { enabled, brokerConfig, wakeGateway } from '#keyper-mqtt';
export { wakeGateway };
import { CONFIG, root } from './config.js';
import type { LockState } from './types.js';

// A gateway id is only unique within one tenant. No user-supplied text in
// MQTT topic filters, IAM resources or AWS's account-wide client ID namespace.
export function clientIdFor(orgId: string, gatewayId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([orgId, gatewayId]))
    .digest('hex');
}

export function mqttConfig(
  key: { orgId: string; keyId: string },
  gatewayId: string,
  binding: unknown,
) {
  if (!enabled || !/^[A-Za-z0-9_-]{1,100}$/.test(gatewayId) || !key.keyId || binding !== key.keyId)
    return undefined;
  return brokerConfig(clientIdFor(key.orgId, gatewayId), gatewayId);
}

// Wait for real work, not every scan, heartbeat, claim or lease extension.
export function wakeCandidates(
  before: Partial<LockState> | undefined,
  after: Partial<LockState> | undefined,
  now: number,
) {
  if (
    after?.status !== 'pending' ||
    after.lockedBy ||
    !after.availableAt ||
    after.availableAt.toMillis() > now ||
    !after.ops?.some((op) => op.state === 'pending')
  )
    return [];
  if (
    before?.status === 'pending' &&
    !before.lockedBy &&
    before.availableAt?.isEqual(after.availableAt) &&
    JSON.stringify(before.ops) === JSON.stringify(after.ops)
  )
    return [];
  return [...new Set(after.candidates)].filter((id) => {
    const at = after.sightings?.[id]?.at?.toMillis();
    return (
      at !== undefined &&
      now - at <= CONFIG.CANDIDATE_STALE * 1000 &&
      /^[A-Za-z0-9_-]{1,100}$/.test(id)
    );
  });
}

export async function wakeGateways(org: string, ids: string[]) {
  if (!enabled || !ids.length) return;
  const gateways = root.collection('orgs').doc(org).collection('gateways');
  const mask = {
    fieldMask: [
      'mqttConnected',
      'mqttApiKeyId',
      'meshMode',
      'meshVia',
      'meshLinkParent',
      'meshLinkParents',
      'settings.meshMode',
    ],
  };
  const snaps = await root.getAll(...[...new Set(ids)].map((id) => gateways.doc(id)), mask);
  const known = new Map(snaps.map((s) => [s.id, s]));
  const routes = new Map<string, string>();
  for (const s of snaps) {
    const via = s.get('meshVia');
    const paired = s.get('meshLinkParents') ?? [s.get('meshLinkParent')];
    if (
      s.get('meshMode') === 'mesh_only' &&
      Array.isArray(paired) &&
      paired.includes(via) &&
      typeof via === 'string' &&
      via !== s.id &&
      /^[A-Za-z0-9_-]{1,63}$/.test(via) &&
      /^[A-Za-z0-9_-]{1,63}$/.test(s.id)
    )
      routes.set(s.id, via);
  }
  const missing = [...new Set(routes.values())].filter((id) => !known.has(id));
  if (missing.length) {
    const relays = await root.getAll(...missing.map((id) => gateways.doc(id)), mask);
    for (const s of relays) known.set(s.id, s);
  }
  // One failure must not prevent delivery to the other candidates. A lost
  // notification leaves the original Firestore work available for polling.
  await Promise.all(
    snaps.map(async (s) => {
      const via = routes.get(s.id);
      const target = via ? known.get(via) : s;
      if (!target?.get('mqttConnected') || !target.get('mqttApiKeyId')) return;
      if (
        via &&
        (target.get('meshMode') !== 'mesh_wifi' || target.get('settings.meshMode') !== 'mesh_wifi')
      )
        return;
      await wakeGateway(org, target.id, via ? s.id : undefined);
    }),
  );
}
