import { randomBytes } from 'node:crypto';
import { FieldValue, type DocumentSnapshot } from 'firebase-admin/firestore';
import { db } from './config.js';
import type { GatewaySettings } from './types.js';

// Each parent uses one PMK. Each parent/child pair gets its own LMK and HMAC
// key. Only the two endpoints can fetch their copy via direct HTTPS.
const MAX_PEERS = 4;
const MAX_ROUTES = 3;
const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-zA-Z0-9_-]{1,63}$/.test(id);
function station(mac: unknown): string {
  return typeof mac === 'string' && /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac)
    ? mac.replaceAll(':', '').toLowerCase()
    : '';
}
const wifi = { mode: 'wifi' };
const childId = (link: DocumentSnapshot): string => link.get('child') ?? link.id;
function parents(settings?: Partial<GatewaySettings>): string[] {
  if (settings?.meshMode !== 'mesh_only' || !validId(settings.meshParent)) return [];
  const backups = settings.meshBackups ?? [];
  if (!Array.isArray(backups) || backups.length >= MAX_ROUTES || !backups.every(validId)) return [];
  const ids = [settings.meshParent, ...backups];
  return new Set(ids).size === ids.length ? ids : [];
}
function registered(gateway: DocumentSnapshot): string[] {
  const ids = gateway.get('meshLinkParents');
  if (Array.isArray(ids) && ids.length <= MAX_ROUTES && ids.every(validId)) return ids;
  const first = gateway.get('meshLinkParent');
  return validId(first) ? [first] : [];
}
const same = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

// Keep the original document ID for the preferred link. "~" cannot occur in
// a gateway ID, so backups cannot collide with another satellite's link.
const linkName = (id: string, parent: string, preferred: string) =>
  parent === preferred ? id : id + '~' + parent;

export async function meshConfig(
  gateway: DocumentSnapshot,
  keyId: string,
  via?: string,
  multi = false,
) {
  const id = gateway.id;
  if (!validId(id)) return wifi;
  const settings = gateway.get('settings') as Partial<GatewaySettings> | undefined;
  const wanted = parents(settings);
  // Changing the list requires direct WiFi. Never hand another relay's
  // secrets to the active relay. Old firmware can still use the preferred link.
  if (via) {
    const configured = registered(gateway);
    // The request header describes the forwarding relay. Use the satellite's
    // own capability so legacy satellites don't restart on every refresh.
    const requested =
      gateway.get('meshFailover') || configured.length > 1 ? wanted : wanted.slice(0, 1);
    return requested.includes(via) && same(requested, configured) ? { mode: 'mesh_only' } : wifi;
  }
  const links = db.collection('meshLinks');
  const mac = station(gateway.get('mac'));
  if (settings?.meshMode === 'mesh_only' || registered(gateway).length) {
    const result = await db.runTransaction(async (tx) => {
      const self = await tx.get(gateway.ref);
      if (!self.exists) return wifi;
      const next = parents(self.get('settings'));
      if (!same(next, wanted) || self.get('settings.meshMode') !== settings?.meshMode) return wifi;
      if (!multi) next.splice(1);
      if (
        settings?.meshMode === 'mesh_only' &&
        (!next.length || next.includes(id) || !mac || mac !== station(self.get('mac')))
      )
        return wifi;
      const previous = registered(self);
      const all = [...new Set([...next, ...previous])];
      if (!all.length) return wifi;
      const hubs = await tx.getAll(...all.map((p) => db.doc('gateways/' + p)));
      const seen = new Set([mac]);
      const peers = [];
      const changes = new Map<string, object>();
      const refresh = new Set<string>();
      for (const parent of next) {
        const hub = hubs.find((h) => h.id === parent)!;
        const channel = hub.get('meshChannel');
        const hubMac = station(hub.get('mac'));
        if (
          hub.get('settings.meshMode') !== 'mesh_wifi' ||
          hub.get('meshMode') !== 'mesh_wifi' ||
          (next.length > 1 && hub.get('meshFailover') !== true) ||
          !hubMac ||
          seen.has(hubMac) ||
          !Number.isInteger(channel) ||
          channel < 1 ||
          channel > 13
        )
          return wifi;
        seen.add(hubMac);
        const members = (await tx.get(links.where('parent', '==', parent).limit(MAX_PEERS + 1)))
          .docs;
        const current = members.find((d) => childId(d) === id);
        const others = members.filter((d) => childId(d) !== id);
        if (others.length >= MAX_PEERS || others.some((d) => d.get('mac') === mac)) return wifi;
        const pmk =
          members.find((d) => d.get('hubMac') === hubMac && d.get('pmk'))?.get('pmk') ??
          randomBytes(16).toString('hex');
        const unchanged =
          current &&
          current.get('keyId') === keyId &&
          current.get('mac') === mac &&
          current.get('hubMac') === hubMac &&
          current.get('pmk') === pmk &&
          current.get('secret');
        const secret = unchanged || randomBytes(48).toString('hex');
        const name = linkName(id, parent, next[0]!);
        if (!unchanged || current?.id !== name) {
          changes.set(name, { child: id, parent, mac, hubMac, keyId, secret, pmk });
          refresh.add(parent);
        }
        peers.push({ id: parent, mac: hubMac, secret, channel, pmk });
      }
      // No writes until every route and capacity check has passed. Refresh
      // both old and new parents, including when reordering a pair of relays.
      for (const old of previous) {
        const name = linkName(id, old, previous[0]!);
        if (!next.includes(old) || linkName(id, old, next[0]!) !== name) {
          if (!changes.has(name)) tx.delete(links.doc(name));
          refresh.add(old);
        }
      }
      for (const [name, data] of changes) tx.set(links.doc(name), data);
      if (!same(previous, next) || changes.size)
        tx.update(self.ref, {
          meshLinkParent: next[0] ?? FieldValue.delete(),
          meshLinkParents: next.length ? next : FieldValue.delete(),
        });
      for (const hub of hubs)
        if (hub.exists && refresh.has(hub.id))
          tx.update(hub.ref, { pendingOps: FieldValue.arrayUnion('check_config') });
      const first = peers[0];
      return first ? { mode: 'mesh_only', channel: first.channel, pmk: first.pmk, peers } : wifi;
    });
    if (settings?.meshMode !== 'mesh_wifi') return result;
  }
  if (settings?.meshMode !== 'mesh_wifi' || !mac) return wifi;
  const members = await links.where('parent', '==', id).limit(MAX_PEERS).get();
  const pmk = members.docs.find((d) => d.get('hubMac') === mac && d.get('pmk'))?.get('pmk');
  return {
    mode: 'mesh_wifi',
    pmk,
    peers: members.docs
      .filter((d) => pmk && d.get('hubMac') === mac && d.get('pmk') === pmk)
      .map((d) => ({ id: childId(d), mac: d.get('mac'), secret: d.get('secret') })),
  };
}

export async function allowRelay(id: string, via: string, path: string): Promise<boolean> {
  if (
    !validId(id) ||
    !validId(via) ||
    id === via ||
    !['/jobs', '/jobs/report', '/jobs/renew', '/gateway-logs', '/gateway-config'].includes(path)
  )
    return false;
  const [primary, backup, hub, leaf] = await db.getAll(
    db.doc('meshLinks/' + id),
    db.doc('meshLinks/' + id + '~' + via),
    db.doc('gateways/' + via),
    db.doc('gateways/' + id),
  );
  const link = primary?.get('parent') === via ? primary : backup;
  if (
    !link?.exists ||
    !hub?.exists ||
    !leaf?.exists ||
    !registered(leaf).includes(via) ||
    hub.get('settings.meshMode') !== 'mesh_wifi' ||
    childId(link) !== id ||
    link.get('parent') !== via ||
    link.get('hubMac') !== station(hub.get('mac')) ||
    link.get('mac') !== station(leaf.get('mac'))
  )
    return false;
  if (path === '/gateway-config') return true;
  // Stop new claims on a removed route, but permit an in-flight lease to
  // finish and the satellite to receive its direct re-provision instruction.
  if (path === '/jobs' && !parents(leaf.get('settings')).includes(via)) return false;
  return (await db.doc('apiKeys/' + link.get('keyId')).get()).exists;
}
