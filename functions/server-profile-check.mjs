// firebase emulators:exec --project demo-keyper --only firestore 'node functions/server-profile-check.mjs'
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Timestamp } from 'firebase-admin/firestore';

assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^(127\.0\.0\.1|localhost):\d+$/);
process.env.GCLOUD_PROJECT = 'demo-keyper';
const { root, withOrg } = await import('./lib/config.js');
const { app } = await import('./lib/api.js');
const { setGatewayServer } = await import('./lib/index.js');
const { pruneServerProfiles } = await import('./lib/server-profile.js');
const orgId = 'profiles-' + Date.now();
const org = root.doc('orgs/' + orgId);
const gatewayId = 'gw-001';
const gw = org.collection('gateways').doc(gatewayId);
const secret = org.collection('serverTransfers').doc(gatewayId);
const source = 'source-' + orgId;
const other = 'other-' + orgId;
const auth = { uid: orgId, token: {} };
const admin = root.doc('admins/' + orgId);
const api = app.listen(0, '127.0.0.1');
await once(api, 'listening');
const endpoint = 'http://127.0.0.1:' + api.address().port;
const info = {
  gatewayId,
  orgId,
  keyId: 'source',
  action: 'test',
  base: 'https://test.example.org:8443/api',
  key: 'destination-key',
};
const queue = (extra = {}) => setGatewayServer.run({ auth, data: { ...info, ...extra } });
const call = (route, body, key = source, headers = {}) =>
  fetch(endpoint + route, {
    method: body ? 'POST' : 'GET',
    headers: {
      'X-Gateway-Id': gatewayId,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
const poll = async (standaloneBase = '') =>
  (
    await call('/jobs', {
      sightings: [],
      gateway: { meshMode: 'wifi', serverProfile: 'firebase', standaloneBase },
    })
  ).json();
const pickup = (key) => call('/server-profile', {}, key);
try {
  await admin.set({ orgId, admin: true });
  await org.collection('apiKeys').doc('source').set({ key: source });
  await org.collection('apiKeys').doc('other').set({ key: other });
  await assert.rejects(queue());
  await poll();
  await assert.rejects(setGatewayServer.run({ data: info }));
  await assert.rejects(queue({ orgId: 'wrong' }));
  await assert.rejects(queue({ keyId: 'other' }));
  await assert.rejects(queue({ key: source }));
  await assert.rejects(queue({ ca: 'invalid' }));
  for (const base of [
    'http://host',
    'https://user@host',
    'https://host/path?key',
    'https://host/../q',
    'https://host:65536',
  ]) {
    await assert.rejects(queue({ base }));
  }
  await queue();
  const snap = await gw.get();
  assert(!JSON.stringify(snap.data()).includes(info.key));
  const probe = { 'X-Keyper-Probe': '1' };
  assert.equal(
    (await (await call('/gateway-config', undefined, source, probe)).json()).serverProfiles,
    1,
  );
  assert.deepEqual(await (await call('/jobs', { profileProbe: true }, source, probe)).json(), {
    profileProbe: true,
    gatewayId,
    jobs: [],
  });
  assert.deepEqual((await gw.get()).data(), snap.data());
  const jobs = await poll();
  assert.deepEqual(jobs.gatewayOps, ['server_profile']);
  assert(!JSON.stringify(jobs).includes(info.key));
  assert.equal((await pickup(other)).status, 403);
  const response = await pickup();
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const saved = await response.json();
  assert.equal(saved.key, info.key);
  assert.equal((await pickup()).status, 403);
  assert(!(await secret.get()).exists);
  assert.equal((await call('/server-profile', { id: saved.id, ok: true })).status, 200);
  assert.equal((await gw.get()).get('standaloneBase'), info.base);
  await assert.rejects(queue({ action: 'switch', base: 'https://other.example.org' }));
  await queue({ action: 'switch' });
  assert.deepEqual((await poll(info.base)).gatewayOps, ['server_profile']);
  const activate = await (await pickup()).json();
  assert.equal(activate.action, 'switch');
  assert.equal(activate.key, undefined);
  assert.equal((await call('/server-profile', { id: saved.id, ok: true })).status, 409);
  assert.equal((await call('/server-profile', { id: activate.id, ok: true })).status, 200);
  assert.equal((await gw.get()).get('profileRequest.status'), 'switching');
  await poll(info.base);
  assert.equal((await gw.get()).get('profileRequest'), undefined);
  await queue();
  await secret.update({ expiresAt: Timestamp.fromMillis(0) });
  assert.equal((await pickup()).status, 403);
  await withOrg(orgId, pruneServerProfiles);
  assert(!(await secret.get()).exists);
  console.log(
    'Profile staging, key binding, expiry, non-claiming probes, switch and return passed',
  );
} finally {
  api.close();
  await root.recursiveDelete(org);
  await admin.delete();
  await root.terminate();
}
