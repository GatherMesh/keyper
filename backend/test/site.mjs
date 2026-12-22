// Integration test for the isolated lab stack built with init-site.py.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connectAsync } from 'mqtt';
import assert from 'node:assert/strict';

const ca = readFileSync('.local/site-lab/ca.pem');
let cookie;
async function call(path, body, headers = {}) {
  const response = await fetch('https://localhost:8444' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200, path);
  if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
  return response.json();
}
await call('/admin/auth/login', {
  email: 'owner@lab.invalid',
  password: readFileSync('.local/site-lab/owner', 'utf8').trim(),
});
const key = randomBytes(24).toString('hex');
const headers = { Authorization: 'Bearer ' + key, 'X-Gateway-Id': 'test-gateway' };
const write = (path, data, action = 'set') =>
  call('/admin/write', { writes: [{ path: 'orgs/lab/' + path, action, data }] }, { cookie });
await write('apiKeys/lab', { id: 'lab', key });
const path = 'gateways/test-gateway';
await write(path, { mqttApiKeyId: 'lab', mqttConnected: true });
const { mqtt } = await call('/api/gateway-config', undefined, headers);
assert.equal(mqtt.host, 'localhost');
assert.equal(mqtt.port, 8883);
assert.ok(mqtt.password && mqtt.password !== key);
const client = await connectAsync('mqtts://localhost:8883', {
  ca,
  clientId: mqtt.clientId,
  username: mqtt.clientId,
  password: mqtt.password,
  reconnectPeriod: 0,
  connectTimeout: 5000,
});
try {
  const topic = 'keyper/v1/' + mqtt.clientId + '/wake';
  await client.subscribeAsync(topic, { qos: 1 });
  const wake = once(client, 'message', { signal: AbortSignal.timeout(5000) });
  await write(path, { pendingOps: ['check_config'] }, 'update');
  const [received, payload] = await wake;
  assert.equal(received, topic);
  assert.equal(payload.toString(), 'wake');
  const poll = await call('/api/jobs', { gateway: { mqttConnected: true }, wake: true }, headers);
  assert.deepEqual(poll.gatewayOps, ['check_config']);
  console.log(
    'Passed HTTPS sign-in, MQTT TLS, gateway-specific subscription, wake and HTTPS job fetch',
  );
} finally {
  await client.endAsync(true);
  await write('apiKeys/lab', {}, 'delete');
}
