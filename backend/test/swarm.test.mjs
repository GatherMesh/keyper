// Targets the isolated smoke stack only, never a configured production URL.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';

const origin = 'http://127.0.0.1:9011';
const docker = (...args) =>
  execFileSync('docker', ['--context', 'colima-keyper', ...args], { encoding: 'utf8' }).trim();
const container = (s) =>
  docker('ps', '-q', '--filter', 'label=com.docker.swarm.service.name=keyper-smoke_' + s).split(
    '\n',
  )[0];
const key = randomBytes(16).toString('hex');
const mac = randomBytes(6).toString('hex').match(/../g).join(':').toUpperCase();
let cookie;
async function request(path, body, headers = {}, status = 200) {
  const r = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (r.headers.has('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
  assert.equal(r.status, status, path + ' HTTP ' + r.status);
  if (status === 200) return r.headers.get('content-type').includes('json') ? r.json() : r.text();
}
const write = (path, data, action = 'set', status = 200) =>
  request('/admin/write', { writes: [{ path, data, action }] }, { cookie }, status);
const read = async (path) =>
  (await request('/admin/read', { reads: [{ kind: 'document', path }] }, { cookie }))[0];
const gateway = (id = 'test-gateway') => ({
  'X-Gateway-Id': id,
  Authorization: 'Bearer ' + key,
  'X-Keyper-Mesh': '2',
});
const poll = {
  gateway: { serverProfile: 'standalone', mqttConnected: true },
  sightings: [{ mac, rssi: -48, settingMode: true, name: 'Test lock' }],
};
const jobs = () => request('/api/jobs', poll, gateway());
const report = (opId, result) =>
  request('/api/jobs/report', { lockId: mac, results: [{ opId, ok: true, result }] }, gateway());
const base = 'orgs/smoke/';
test('Swarm customer stack with PostgreSQL and MQTT', async () => {
  assert.ok(container('app'));
  assert.match(await request('/'), /Keyper/);
  await request('/admin/read', { reads: [] }, {}, 401);
  await request(
    '/admin/auth/register',
    { email: 'test@example.invalid', password: 'password' },
    {},
    403,
  );
  await request('/admin/auth/login', {
    email: 'owner@smoke.invalid',
    password: readFileSync('.local/smoke/owner', 'utf8').trim(),
  });
  assert.equal((await read('orgs/another')).error, 'Permission denied');
  assert.equal((await read(base + 'lockSecrets/' + mac)).error, 'Permission denied');
  await write(base + 'lockState/' + mac, {}, 'set', 403);
  await request(
    '/admin/write',
    {
      writes: [
        { path: base + 'users/rollback', action: 'set', data: { id: 'rollback' } },
        { path: 'orgs/another/users/test', action: 'set', data: {} },
      ],
    },
    { cookie },
    403,
  );
  assert.equal((await read(base + 'users/rollback')).rows.length, 0);
  await write(base + 'apiKeys/test', { key, id: 'test' });
  await jobs();
  await write(base + 'gateways/test-gateway', { mqttApiKeyId: 'test' }, 'update');
  const config = await request('/api/gateway-config', undefined, gateway());
  assert.ok(config.mqtt?.password && config.mqtt.password !== key && !config.mqtt.endpoint);
  const sub = spawn('docker', [
    '--context',
    'colima-keyper',
    'exec',
    container('mqtt'),
    'mosquitto_sub',
    '-C',
    '1',
    '-W',
    '10',
    '-t',
    'keyper/v1/' + config.mqtt.clientId + '/wake',
  ]);
  const wake = once(sub.stdout, 'data', { signal: AbortSignal.timeout(11000) });
  await new Promise((r) => setTimeout(r, 400));
  const lock = base + 'locks/' + mac;
  assert.equal((await read(lock)).rows[0].data.adopted, false);
  await write(lock, { adoptRequested: { $transform: 'timestamp' } }, 'update');
  assert.equal((await wake)[0].toString().trim(), 'wake');
  const claimed = (await Promise.all([jobs(), jobs(), jobs(), jobs()])).flatMap((r) => r.jobs);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].ops[0].action, 'adopt');
  await request('/api/jobs/report', { lockId: mac, results: [] }, gateway('other'), 409);
  await report('adopt', { aesKeyHex: '12'.repeat(16), adminPs: 123, unlockKey: 456 });
  assert.equal((await read(lock)).rows[0].data.adopted, true);
  assert.ok(
    (await request('/admin/call/getUnlockCredentials', { mac }, { cookie })).locks[0].unlockKey ===
      456,
  );
  for (const remove of [false, true]) {
    await write(
      lock,
      {
        'desired.credentials.codeabc:r0:pin': remove
          ? { $transform: 'delete' }
          : { type: 'passcode', value: '123456', present: true },
      },
      'update',
    );
    const [job] = (await jobs()).jobs;
    assert.equal(job.ops[0].action, remove ? 'remove_passcode' : 'ensure_passcode');
    await report(job.ops[0].opId);
  }
  const rpc = await request(
    '/api/mcp',
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'create_access_code',
        arguments: { name: 'Guest PIN', code: '654321', lockIds: [mac] },
      },
    },
    gateway(),
  );
  const created = JSON.parse(rpc.result.content[0].text);
  assert.deepEqual(created.provisioningTo, [mac]);
  await report((await jobs()).jobs[0].ops[0].opId);
  assert.ok(
    (await request('/api/codes', undefined, gateway())).codes.some(
      (c) => c.id === created.id && c.appliedLocks === 1,
    ),
  );
  for (const [id, mode, last] of [
    ['hub', 'mesh_wifi', '01'],
    ['leaf', 'wifi', '02'],
  ]) {
    await request(
      '/api/jobs',
      {
        gateway: {
          mac: '01:00:00:00:00:' + last,
          meshMode: mode,
          meshChannel: 6,
          meshFailover: true,
        },
      },
      gateway(id),
    );
    await write(
      base + 'gateways/' + id,
      {
        settings: id === 'hub' ? { meshMode: mode } : { meshMode: 'mesh_only', meshParent: 'hub' },
      },
      'update',
    );
  }
  const leaf = await request('/api/gateway-config', undefined, gateway('leaf'));
  const hub = await request('/api/gateway-config', undefined, gateway('hub'));
  assert.ok(leaf.mesh.peers[0].secret && leaf.mesh.peers[0].secret === hub.mesh.peers[0].secret);
  const version = 'test-' + key.slice(0, 8);
  docker(
    'exec',
    container('app'),
    'node',
    'dist/main.mjs',
    'publish-firmware',
    'demo',
    version,
    'public/index.html',
    'public/index.html',
  );
  await write(base + 'gateways/test-gateway', { fwTarget: version }, 'update');
  assert.ok((await request('/api/firmware?board=demo&version=old', undefined, gateway())).update);
  assert.equal(
    await request('/api/firmware/binary?board=demo&version=' + version, undefined, gateway()),
    await request('/'),
  );
  await write(base + 'apiKeys/test', {}, 'delete');
  await request('/api/gateway-config', undefined, gateway(), 401);
});
