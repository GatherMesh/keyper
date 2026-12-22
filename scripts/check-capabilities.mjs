// Run: node scripts/check-capabilities.mjs. All database and BLE I/O is mocked.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
function load(source, imports = {}) {
  const exports = {};
  new Function(
    'require',
    'exports',
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
  )((name) => {
    assert.ok(name in imports, `Unexpected import: ${name}`);
    return imports[name];
  }, exports);
  return exports;
}
const types = load(read('../functions/src/types.ts'));
const { featureValueFrom, isOneShot } = types;
assert.equal(isOneShot('read_features'), true);
assert.equal(featureValueFrom('64000000000000000020000000'), '200000000000000000000000');
assert.equal(featureValueFrom('6400000000'), '0');
for (const raw of [undefined, '', '64', '64000000', '640000000000', 'xx00000000']) {
  assert.equal(featureValueFrom(raw), '');
}

let lockDoc = { adopted: true };
let state = {
  status: 'pending',
  attempt: 1,
  lockedBy: 'gateway',
  ops: [
    { opId: 'credential', action: 'ensure_card', state: 'pending' },
    { opId: 'read_features', action: 'read_features', payload: { value: 'old' }, state: 'done' },
  ],
};
let queued = 0;
const settings = load(read('../functions/src/settings.ts'), {
  'firebase-admin/firestore': {
    FieldValue: { serverTimestamp: () => 123 },
    Timestamp: { now: () => 123 },
  },
  './types.js': types,
  './config.js': {
    db: {
      doc: (path) => ({
        path,
        get: async () => ({ exists: !!lockDoc, get: (key) => lockDoc?.[key] }),
      }),
      runTransaction: async (fn) =>
        fn({
          get: async () => ({ data: () => state }),
          set: (_ref, update) => {
            queued++;
            state = { ...state, ...update };
          },
        }),
    },
  },
});
let requestResult;
const ref = {
  set: async (result) => {
    requestResult = result;
  },
};
await settings.handleSettingsRequest('lock', ref, { action: 'read_features', value: 'refresh-id' });
assert.equal(requestResult.resolved, true);
assert.equal(state.lockedBy, 'gateway');
assert.equal(state.ops[0].opId, 'credential');
assert.equal(state.ops[1].payload.value, 'refresh-id');
assert.equal(state.ops[1].action, 'read_features');
for (lockDoc of [null, { adopted: false }, { static: true }]) {
  await settings.handleSettingsRequest('lock', ref, { action: 'read_features', value: 'id' });
  assert.equal(requestResult.error, 'lock not adopted');
}
await settings.handleSettingsRequest('lock', ref, { action: 'read_features' });
assert.equal(requestResult.error, 'invalid action/value');
assert.equal(queued, 1);

// Exercise the actual report branch and merge writes without starting the HTTP server.
const api = read('../functions/src/api.ts');
const reportBody = api.slice(
  api.indexOf('          const features = r.result?.features;'),
  api.indexOf('        } else if (r.ok && isReadBattery(op.action))'),
);
const report = new Function(
  'r',
  'op',
  'featureValueFrom',
  `
  let refreshedFeatures = null;
  const failOp = (op, error) => { op.lastError = error; };
  ${reportBody}
  return refreshedFeatures;
`,
);
const writeBody = api.slice(
  api.indexOf('      if (refreshedFeatures !== null) {'),
  api.indexOf('      // A battery read succeeded:'),
);
const writes = [];
const persist = new Function(
  'refreshedFeatures',
  'featureValueFrom',
  't',
  'db',
  `
  const lockId = 'lock', now = 123;
  ${writeBody}
`,
);
for (const features of ['', '640000000000', 42, undefined]) {
  const op = { state: 'pending' };
  assert.equal(report({ result: { features } }, op, featureValueFrom), null);
  assert.equal(op.state, 'pending');
  assert.match(op.lastError, /invalid feature bytes/);
}
const op = { state: 'pending', lastError: 'previous failure' };
const raw = '64000000000000000020000000';
assert.equal(report({ result: { features: raw } }, op, featureValueFrom), raw);
assert.equal(op.state, 'done');
assert.equal(op.lastError, null);
const tx = { set: (...args) => writes.push(args) };
const db = { doc: (path) => path };
persist(null, featureValueFrom, tx, db);
assert.equal(writes.length, 0);
persist(raw, featureValueFrom, tx, db);
assert.deepEqual(writes, [
  ['locks/lock', { featureValue: '200000000000000000000000', featuresAt: 123 }, { merge: true }],
  ['lockSecrets/lock', { features: raw }, { merge: true }],
]);

// Exercise the portable reader's actual method with a fake BLE response.
const core = read('../src/ttlock-core/lock.ts');
const method = core.slice(
  core.indexOf('  async readFeatures('),
  core.indexOf('  /** Read battery from'),
);
const { Reader } = load(
  `const { CommandType, buildSearchFeature, toHex } = require('protocol');
  export class Reader { ${method} }`,
  {
    protocol: {
      CommandType: { SEARCH_DEVICE_FEATURE: 1 },
      buildSearchFeature: () => new Uint8Array(),
      toHex: (bytes) => Buffer.from(bytes).toString('hex'),
    },
  },
);
const reader = new Reader();
let response = { payload: Uint8Array.from([100, 0, 0, 0, 1]), success: true };
let authenticated = false;
reader.beginAdmin = async () => {
  authenticated = true;
};
reader.send = async (command, payload) => {
  assert.equal(authenticated, true);
  assert.equal(command, 1);
  assert.equal(payload.length, 0);
  return response;
};
reader.toResult = (r) => ({ success: r.success, error: r.success ? undefined : 'rejected' });
assert.equal((await reader.readFeatures({})).features, '6400000001');
response = { ...response, payload: new Uint8Array(6) };
assert.equal((await reader.readFeatures({})).success, false);
response = { ...response, success: false };
assert.equal((await reader.readFeatures({})).error, 'rejected');
reader.send = async () => {
  throw new Error('timed out');
};
await assert.rejects(reader.readFeatures({}), /timed out/);
console.log(
  'Capability decode, queue, report validation, merge persistence and portable BLE checks passed',
);
