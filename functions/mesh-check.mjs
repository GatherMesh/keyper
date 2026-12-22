// Run after compiling functions, against an isolated local Firestore emulator.
import assert from 'node:assert/strict';
import { Timestamp } from 'firebase-admin/firestore';
import { once } from 'node:events';
assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(localhost|127\.0\.0\.1):\d+$/);
process.env.GCLOUD_PROJECT = 'demo-keyper';
const { root } = await import('./lib/config.js');
const { app } = await import('./lib/api.js');
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const org = root.doc('orgs/mesh-' + Date.now());
const router = org.collection('gateways').doc('relay');
const leaf = org.collection('gateways').doc('leaf');
const leafKey = org.collection('apiKeys').doc('leaf');
const key = (id) => org.id + '-' + id;
async function call(id, via, path = '/gateway-config', body, status = 200, version = '2') {
  const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + key(via || id),
      'X-Gateway-Id': id,
      'X-Keyper-Mesh': version,
      ...(via ? { 'X-Mesh-Relay': via } : {}),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, status);
  return result;
}
try {
  for (const id of ['leaf', 'relay', 'other', 'third']) {
    await org
      .collection('apiKeys')
      .doc(id)
      .set({ key: key(id) });
  }
  await router.set({ mac: '02:00:00:00:00:01', settings: { meshMode: 'mesh_wifi' } });
  await leaf.set({ mac: '02:00:00:00:00:02' });
  assert.equal((await call('leaf')).mesh.mode, 'wifi');
  await call('leaf', null, '/jobs', { gateway: { ssid: 'Office', bssid: '021122334455' } });
  assert.equal((await leaf.get()).get('bssid'), '02:11:22:33:44:55');
  await leaf.update({ settings: { meshMode: 'mesh_only', meshParent: 'relay' } });
  assert.equal((await call('leaf')).mesh.mode, 'wifi'); // wait for a confirmed relay
  await call('relay', null, '/jobs', {
    gateway: { meshMode: 'mesh_wifi', meshChannel: 6, meshFailover: true },
  });
  const link = (await call('leaf')).mesh;
  assert.equal(link.mode, 'mesh_only');
  assert.equal(link.channel, 6);
  assert.equal(link.peers[0].mac, '020000000001');
  assert.match(link.peers[0].secret, /^[0-9a-f]{96}$/);
  const hub = (await call('relay')).mesh;
  assert.match(link.pmk, /^[0-9a-f]{32}$/);
  assert.equal(hub.pmk, link.pmk);
  assert.equal((await router.get()).get('pmk'), undefined);
  assert.equal((await leaf.get()).get('pmk'), undefined);
  const other = org.collection('gateways').doc('other');
  await other.set({
    mac: '02:00:00:00:00:04',
    settings: { meshMode: 'mesh_only', meshParent: 'relay' },
  });
  const second = (await call('other')).mesh;
  assert.equal(second.pmk, hub.pmk);
  assert.notEqual(second.peers[0].secret, link.peers[0].secret);
  assert.equal((await call('relay')).mesh.peers.length, 2);
  await other.update({ settings: { meshMode: 'wifi' } });
  await call('other');
  assert.equal((await call('relay')).mesh.pmk, hub.pmk);
  assert.equal(hub.peers[0].id, 'leaf');
  assert.equal(hub.peers[0].secret, link.peers[0].secret);
  assert.equal((await leaf.get()).get('secret'), undefined);
  assert.deepEqual((await call('leaf', 'relay')).mesh, { mode: 'mesh_only' });
  await call('leaf', 'other', '/gateway-config', undefined, 403);
  await call('leaf', 'relay', '/wifi', undefined, 403);
  const report = {
    gateway: { meshMode: 'mesh_only', meshChannel: 6, rssi: -68, ip: '', ssid: '' },
    sightings: [{ mac: '02:00:00:00:00:03', rssi: -55 }],
  };
  assert.equal((await call('leaf', 'relay', '/jobs', report)).gatewayId, 'leaf');
  const seen = await leaf.get();
  assert.equal(seen.get('meshVia'), 'relay');
  assert.equal(seen.get('bssid'), undefined);
  assert.equal(seen.get('rssi'), -68);
  assert.equal((await router.get()).get('meshMode'), 'mesh_wifi');
  assert.equal(
    (await org.collection('lockState').doc('02:00:00:00:00:03').get()).get('sightings.leaf.rssi'),
    -55,
  );
  const lockId = '02:00:00:00:00:03';
  const state = org.collection('lockState').doc(lockId);
  await state.update({
    status: 'pending',
    availableAt: Timestamp.fromMillis(0),
    ops: [{ opId: 'read', action: 'read_battery', state: 'pending', attempts: 0, payload: {} }],
  });
  const claim = await call('leaf', 'relay', '/jobs', report);
  assert.equal(claim.jobs[0].lockId, lockId);
  assert.equal((await state.get()).get('lockedBy'), 'leaf');
  await call('relay', null, '/jobs/renew', { lockId }, 409);
  await call('leaf', 'relay', '/jobs/renew', { lockId });
  await other.update({
    settings: { meshMode: 'mesh_wifi' },
    meshMode: 'mesh_wifi',
    meshChannel: 11,
  });
  await leaf.update({ 'settings.meshBackups': ['other'] });
  await call('leaf', 'other', '/jobs', report, 403);
  // A v2 forwarder must not cause a legacy satellite to keep restarting.
  assert.deepEqual((await call('leaf', 'relay')).mesh, { mode: 'mesh_only' });
  await call('leaf', 'relay', '/jobs', {
    ...report,
    gateway: { ...report.gateway, meshFailover: true },
  });
  assert.deepEqual((await call('leaf', 'relay')).mesh, { mode: 'wifi' });
  const legacy = await call('leaf', null, '/gateway-config', undefined, 200, '1');
  assert.equal(legacy.mesh.peers.length, 1);
  // An old relay cannot answer health probes. No partial pairing.
  assert.equal((await call('leaf')).mesh.mode, 'wifi');
  assert.equal((await call('other')).mesh.peers.length, 0);
  await other.update({ meshFailover: true });
  const routes = (await call('leaf')).mesh.peers;
  assert.deepEqual(
    routes.map((p) => [p.id, p.channel]),
    [
      ['relay', 6],
      ['other', 11],
    ],
  );
  assert.notEqual(routes[1].secret, routes[0].secret);
  assert.notEqual(routes[1].pmk, routes[0].pmk);
  const backup = (await call('other')).mesh;
  assert.equal(backup.peers[0].secret, routes[1].secret);
  assert.equal(backup.pmk, routes[1].pmk);
  assert.deepEqual((await call('leaf', 'other')).mesh, { mode: 'mesh_only' });
  const paths = [
    { id: 'relay', channel: 6, reachable: false },
    { id: 'other', channel: 11, rssi: -56, reachable: true },
  ];
  const retry = await call('leaf', 'other', '/jobs', {
    ...report,
    gateway: {
      ...report.gateway,
      meshFailover: true,
      meshPaths: [paths[0], { ...paths[1], reachable: false, secret: 'unexpected' }, paths[0]],
    },
  });
  assert.equal(retry.claimed, 0);
  const moved = await leaf.get();
  assert.equal(moved.get('meshVia'), 'other');
  assert.equal(moved.get('meshChannel'), 11);
  assert.equal(moved.get('rssi'), -56);
  assert.deepEqual(moved.get('meshPaths'), paths);
  await call('leaf', 'other', '/jobs/renew', { lockId });
  const result = { lockId, results: [{ opId: 'read', ok: true, result: { battery: 78 } }] };
  await leaf.update({ settings: { meshMode: 'wifi' } });
  await call('leaf', 'relay', '/jobs', report, 403);
  await call('leaf', 'other', '/jobs/report', result);
  await leaf.update({ settings: { meshMode: 'mesh_only', meshParent: 'relay' } });
  await call('leaf', 'relay', '/jobs/report', result, 409);
  assert.equal((await org.collection('locks').doc(lockId).get()).get('battery'), 78);
  await leafKey.delete();
  await call('leaf', 'relay', '/jobs', report, 403);
  await call('leaf', 'other', '/jobs', report, 403);
  await leafKey.set({ key: key('leaf') });
  // Filling a third relay must leave both established links intact.
  const third = org.collection('gateways').doc('third');
  await third.set({
    mac: '02:00:00:00:00:05',
    settings: { meshMode: 'mesh_wifi' },
    meshMode: 'mesh_wifi',
    meshFailover: true,
    meshChannel: 1,
  });
  const slots = Array.from({ length: 4 }, (_, i) => org.collection('meshLinks').doc('slot' + i));
  await Promise.all(slots.map((slot) => slot.set({ parent: third.id })));
  await leaf.update({ 'settings.meshBackups': ['other', third.id] });
  assert.deepEqual((await call('leaf')).mesh, { mode: 'wifi' });
  assert.deepEqual((await leaf.get()).get('meshLinkParents'), ['relay', 'other']);
  await slots[0].delete();
  const triple = (await call('leaf')).mesh.peers;
  assert.equal(triple.length, 3);
  assert.deepEqual(triple.slice(0, 2), routes);
  assert.deepEqual((await call('leaf', third.id)).mesh, { mode: 'mesh_only' });
  // Changing preference should retain peer keys and remove obsolete links.
  await leaf.update({ 'settings.meshParent': 'other', 'settings.meshBackups': ['relay'] });
  assert.deepEqual((await call('leaf')).mesh.peers, [routes[1], routes[0]]);
  assert.equal((await call('relay')).mesh.peers.length, 1);
  assert.equal((await call('other')).mesh.peers.length, 1);
  await call('leaf', third.id, '/gateway-config', undefined, 403);
  await leaf.update({ settings: { meshMode: 'wifi' } });
  assert.deepEqual((await call('leaf', 'relay')).mesh, { mode: 'wifi' });
  assert.equal((await call('leaf')).mesh.mode, 'wifi');
  assert.deepEqual((await call('relay')).mesh.peers, []);
  assert.deepEqual((await call('other')).mesh.peers, []);
  await call('leaf', 'other', '/jobs', report, 403);
  await call('leaf', 'relay', '/jobs', report, 403);
  await call('leaf', null, '/jobs', {
    gateway: { meshMode: 'wifi', meshChannel: 11, ssid: 'Office', bssid: '02:11:22:33:44:66' },
  });
  const direct = await leaf.get();
  assert.equal(direct.get('meshVia'), undefined);
  assert.equal(direct.get('meshPaths'), undefined);
  assert.equal(direct.get('meshLinkParents'), undefined);
  assert.equal(direct.get('bssid'), '02:11:22:33:44:66');
  await call('leaf', null, '/jobs', { gateway: { rssi: -60 } });
  assert.equal((await leaf.get()).get('bssid'), '02:11:22:33:44:66');
  // A legacy full WiFi report carries an SSID but cannot identify its current AP.
  await call('leaf', null, '/jobs', { gateway: { ssid: 'Office' } });
  assert.equal((await leaf.get()).get('bssid'), undefined);
  console.log(
    'Mesh pairing, relay permissions, sighting ownership, revocation and WiFi return passed',
  );
} finally {
  server.close();
  await root.terminate();
}
