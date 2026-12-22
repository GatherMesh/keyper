// Run from the repo root after npm --prefix functions run build:
// firebase emulators:exec --project demo-keyper --only firestore 'node functions/mqtt-check.mjs'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { IoTDataPlaneClient } from '@aws-sdk/client-iot-data-plane';
import { Timestamp } from 'firebase-admin/firestore';

assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^(127\.0\.0\.1|localhost):\d+$/);
process.env.GCLOUD_PROJECT = 'demo-keyper';
process.env.KEYPER_IOT_ENDPOINT = 'test-ats.iot.ap-southeast-2.amazonaws.com';
process.env.KEYPER_IOT_ROLE_ARN = 'arn:aws:iam::123456789012:role/keyper-publisher';
const published = [];
IoTDataPlaneClient.prototype.send = async (command) => published.push(command.input);
const { root, withOrg } = await import('./lib/config.js');
const { app } = await import('./lib/api.js');
const { clientIdFor, wakeCandidates, wakeGateways } = await import('./lib/mqtt.js');
const { mqttWakeOnLockState, mqttWakeOnGateway } = await import('./lib/index.js');
const { handleUnlockRequest } = await import('./lib/unlock.js');
const orgId = 'test-' + Date.now();
const org = root.doc('orgs/' + orgId);
const keyRef = org.collection('apiKeys').doc('old');
const key = 'test-key-' + orgId;
const gatewayId = 'gw-001';
const old = 'gw-002';
const id = clientIdFor(orgId, gatewayId);
assert.notEqual(id, clientIdFor('other', gatewayId));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
function request(path, gateway, body) {
  return fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + key,
      'X-Gateway-Id': gateway,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

try {
  await keyRef.set({ key });
  assert.equal((await (await request('/gateway-config', gatewayId)).json()).mqtt, undefined);
  assert.equal((await request('/mqtt/authorize', gatewayId, {})).status, 403);
  const gwRef = org.collection('gateways').doc(gatewayId);
  const stale = Timestamp.fromMillis(Date.now() - 300_000);
  await gwRef.update({ mqttApiKeyId: keyRef.id, lastSeen: stale });
  // Exercise the actual inline CloudFormation Lambda against our local API.
  const yaml = readFileSync(new URL('../aws/keyper-iot.yaml', import.meta.url), 'utf8');
  const code = yaml.split('ZipFile: |\n')[1].split('\n  AuthorizerInvoke:')[0];
  const lambda = {};
  Function(
    'exports',
    'process',
    code,
  )(lambda, { env: { VERIFY_URL: base + '/mqtt/authorize', IOT_ARN: 'test:' } });
  const login = (password = key, username = gatewayId, clientId = id) =>
    lambda.handler({
      protocolData: {
        mqtt: {
          username: username + '?x-amz-customauthorizer-name=KeyperGateway',
          clientId,
          password: Buffer.from(password).toString('base64'),
        },
      },
    });
  assert.equal((await login('incorrect')).isAuthenticated, false);
  assert.equal((await login(key, old)).isAuthenticated, false);
  assert.equal(
    (await login(key, gatewayId, clientIdFor('other', gatewayId))).isAuthenticated,
    false,
  );
  const allowed = await login();
  assert.equal(allowed.isAuthenticated, true);
  // An authorizer refresh alone must never make a silent device look online.
  assert.ok((await gwRef.get()).get('lastSeen').isEqual(stale));
  const topic = 'keyper/v1/' + id + '/wake';
  assert.deepEqual(
    allowed.policyDocuments[0].Statement.map((p) => [p.Action, p.Resource]),
    [
      ['iot:Connect', 'test:client/' + id],
      ['iot:Subscribe', 'test:topicfilter/' + topic],
      ['iot:Receive', 'test:topic/' + topic],
    ],
  );
  assert.equal((await (await request('/gateway-config', gatewayId)).json()).mqtt.clientId, id);
  assert.equal((await (await request('/gateway-config', old)).json()).mqtt, undefined);

  const mac = 'AB:CD:EF:12:34:56';
  const sight = { sightings: [{ mac, rssi: -52 }] };
  const legacy = () => request('/jobs', old, sight).then((r) => r.json());
  const wake = () =>
    request('/jobs', gatewayId, {
      sightings: [],
      wake: true,
      gateway: { mqttConnected: true },
    }).then((r) => r.json());
  await legacy();
  await request('/jobs', gatewayId, { ...sight, gateway: { mqttConnected: true } });
  const heartbeat = await gwRef.get();
  assert.equal(heartbeat.get('mqttConnected'), true);
  assert.ok(heartbeat.get('lastSeen').toMillis() > stale.toMillis());
  const state = org.collection('lockState').doc(mac);
  const before = await state.get();
  const unlockRequested = Timestamp.now();
  await withOrg(orgId, () => handleUnlockRequest(mac, undefined, { unlockRequested }));
  assert.equal(published.length, 1); // direct wake after the transaction
  const after = await state.get();
  await mqttWakeOnLockState.run({ params: { orgId }, data: { before, after } });
  assert.equal(published.length, 1);
  assert.deepEqual(published[0], { topic, payload: Buffer.from('wake'), qos: 1, retain: false });
  assert.deepEqual(wakeCandidates(after.data(), after.data(), Date.now()), []);
  assert.deepEqual(wakeCandidates(undefined, after.data(), Date.now() + 300000), []);
  // An MQTT wake has no BLE sightings but still refreshes gateway liveness.
  await gwRef.update({ lastSeen: stale });
  const results = await Promise.all([wake(), legacy()]);
  assert.equal(results[0].claimed + results[1].claimed, 1);
  assert.ok((await gwRef.get()).get('lastSeen').toMillis() > stale.toMillis());
  assert.equal((await wake()).claimed, 0);
  const leased = await state.get();
  assert.deepEqual(wakeCandidates(after.data(), leased.data(), Date.now()), []);
  assert.ok(leased.get('sightings')[gatewayId].at.isEqual(before.get('sightings')[gatewayId].at));
  const last = await gwRef.get();
  assert.equal(last.get('mqttConnected'), true);
  assert.equal(last.get('seenCount'), 1);
  await gwRef.update({ pendingOps: ['check_config'] });
  await mqttWakeOnGateway.run({
    params: { orgId, gatewayId },
    data: { before: last, after: await gwRef.get() },
  });
  assert.equal(published.length, 2);
  assert.deepEqual((await wake()).gatewayOps, ['check_config']);
  await gwRef.update({ meshMode: 'mesh_wifi', 'settings.meshMode': 'mesh_wifi' });
  const leaf = org.collection('gateways').doc('gw-leaf');
  await leaf.set({
    meshMode: 'mesh_only',
    meshVia: gatewayId,
    meshLinkParent: gatewayId,
    mqttConnected: false,
  });
  await wakeGateways(orgId, [leaf.id, leaf.id]);
  const meshWake = { topic, payload: Buffer.from('mesh:gw-leaf'), qos: 1, retain: false };
  assert.deepEqual(published.slice(2), [meshWake]);
  await wakeGateways(orgId, [gatewayId, leaf.id]);
  assert.deepEqual(
    published
      .slice(3)
      .map((p) => p.payload.toString())
      .sort(),
    ['mesh:gw-leaf', 'wake'],
  );
  const prior = await leaf.get();
  await leaf.update({ pendingOps: ['check_config'] });
  await mqttWakeOnGateway.run({
    params: { orgId, gatewayId: leaf.id },
    data: { before: prior, after: await leaf.get() },
  });
  assert.deepEqual(published.slice(5), [meshWake]);
  await leaf.update({ meshLinkParent: 'other' });
  await wakeGateways(orgId, [leaf.id]);
  await leaf.update({ meshLinkParent: gatewayId });
  await gwRef.update({ 'settings.meshMode': 'wifi' });
  await wakeGateways(orgId, [leaf.id]);
  assert.equal(published.length, 6);
  await org
    .collection('gateways')
    .doc('backup')
    .set({
      meshMode: 'mesh_wifi',
      settings: { meshMode: 'mesh_wifi' },
      mqttConnected: true,
      mqttApiKeyId: 'bound',
    });
  await leaf.update({ meshVia: 'backup', meshLinkParents: [gatewayId, 'backup'] });
  await wakeGateways(orgId, [leaf.id]);
  assert.deepEqual(published.slice(6), [
    { ...meshWake, topic: 'keyper/v1/' + clientIdFor(orgId, 'backup') + '/wake' },
  ]);
  await state.update({ status: 'done', lockedBy: null, ops: [] });
  await withOrg(orgId, () => handleUnlockRequest(mac, undefined, { unlockRequested }));
  assert.equal((await state.get()).get('status'), 'done');
  assert.equal(published.length, 7);
  await request('/jobs', gatewayId, { ...sight, gateway: { mqttConnected: false } });
  const fallback = await gwRef.get();
  assert.equal(fallback.get('mqttApiKeyId'), keyRef.id);
  assert.equal(fallback.get('mqttConnected'), false);
  await keyRef.delete();
  assert.equal((await login()).isAuthenticated, false);
  console.log(
    'PASS mqtt key binding, Lambda, wake dispatch, heartbeat, polling fallback, gateway ops and mixed fleet lease',
  );
} finally {
  server.close();
  await root.terminate();
}
