// Run: node scripts/check-lockout.mjs (no Firebase connection or lock writes).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { parse, compileScript } from '@vue/compiler-sfc';
import * as vue from 'vue';

function load(source, imports = {}) {
  const exports = {};
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('require', 'exports', code)((name) => {
    assert.ok(name in imports, `Unexpected import: ${name}`);
    return imports[name];
  }, exports);
  return exports;
}
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const requests = [];
const service = load(read('../src/services/locks.ts'), {
  'firebase/firestore': {
    collection: () => ({}),
    addDoc: async (_ref, request) => requests.push(request),
    serverTimestamp: () => 123,
  },
  './firebase': { orgRef: () => ({}) },
});
const { lockoutValue, parseLockout } = service;
assert.equal(lockoutValue(false, NaN, NaN), '3:0,0,0,0');
assert.equal(lockoutValue(true, 5, 5), '3:5,7,1,44');
assert.equal(lockoutValue(true, 50, 15), '3:50,7,3,132');
assert.equal(lockoutValue(true, 1, 1, 4), '3:1,4,0,60');
for (const args of [
  [0, 5],
  [51, 5],
  [1.5, 5],
  [5, 0],
  [5, 16],
  [5, 1.5],
  [NaN, 5],
  [5, Infinity],
  ['', 5],
  [5, 5, 8],
]) {
  assert.throws(() => lockoutValue(true, ...args), /Lockout requires/);
}
assert.deepEqual(parseLockout('5,4,1,44'), { enabled: true, attempts: 5, modes: 4, minutes: 5 });
assert.equal(parseLockout('0,0,0,0').enabled, false);
for (const value of [undefined, '', '5,7,1', '5,7,256,0', '-1,7,0,60', '5,8,0,60', '5,7,1,44x']) {
  assert.equal(parseLockout(value), null);
}

const domain = load(read('../src/data/access-control.ts'));
const lock = vue.reactive({ featureValue: (1n << 93n).toString(16), settings: {} });
const state = vue.reactive({ ops: [] });
const notices = [];
const { descriptor } = parse(read('../src/components/LockSettingsDialog.vue'));
const component = load(compileScript(descriptor, { id: 'lockout-check' }).content, {
  vue: { ...vue, useModel: () => vue.ref(true) },
  quasar: { useQuasar: () => ({ notify: (notice) => notices.push(notice) }) },
  '@/stores/data': { useDataStore: () => ({ lockById: () => lock, lockStateById: () => state }) },
  '@/stores/auth': { useAuthStore: () => ({ email: 'test@example.com' }) },
  '@/services/locks': service,
  '@/data/access-control': domain,
});
const scope = vue.effectScope();
const dialog = scope.run(() => component.default.setup({ lockId: 'test' }, { expose() {} }));
assert.equal(dialog.supportsLockout.value, true);
assert.equal(dialog.form.lockoutEnabled, null);
assert.equal(dialog.dirty.value, false);
assert.deepEqual(dialog.pendingWrites(), []);
dialog.form.lockoutEnabled = false;
assert.deepEqual(dialog.pendingWrites(), [{ action: 'set_param', value: '3:0,0,0,0' }]);
dialog.form.lockoutEnabled = true;
dialog.form.lockoutAttempts = 51;
assert.ok(dialog.lockoutError.value);
await dialog.save();
assert.equal(requests.length, 0);
dialog.form.lockoutAttempts = 5;
dialog.form.advertisingSeconds = 2;
await dialog.save();
assert.deepEqual(
  requests.map(({ value }) => value),
  ['3:5,7,1,44', '4:20'],
);
// Missing/old/different parameter ops must not report the new settings as applied.
state.ops = [{ action: 'set_param', payload: { value: '3:0,0,0,0' }, state: 'done' }];
await vue.nextTick();
assert.equal(notices.length, 0);
state.ops = [{ action: 'set_param', payload: { value: '4:20' }, state: 'done' }];
await vue.nextTick();
assert.equal(notices.length, 0);
state.ops.push({
  action: 'set_param',
  payload: { value: '3:5,7,1,44' },
  state: 'parked',
  lastError: 'Unsupported',
});
await vue.nextTick();
assert.equal(notices.at(-1).type, 'negative');
assert.match(notices.at(-1).caption, /Failed-attempt lockout: Unsupported/);
assert.equal(dialog.busy.value, false);
lock.settings = { params: { 3: '5,4,1,44' } };
dialog.open.value = true;
await vue.nextTick();
assert.equal(dialog.dirty.value, false);
dialog.form.lockoutMinutes = 10;
assert.deepEqual(dialog.pendingWrites(), [{ action: 'set_param', value: '3:5,4,2,88' }]);
await dialog.save();
state.ops = [{ action: 'set_param', payload: { value: '3:5,4,2,88' }, state: 'done' }];
await vue.nextTick();
assert.equal(notices.at(-1).type, 'positive');
assert.equal(dialog.open.value, false);
lock.featureValue = '0';
assert.equal(dialog.supportsLockout.value, false);
assert.deepEqual(dialog.pendingWrites(), []);
delete lock.featureValue;
assert.equal(dialog.supportsLockout.value, false);
dialog.open.value = true;
await vue.nextTick();
dialog.tryLockout.value = true;
assert.equal(dialog.canWriteLockout.value, true);
assert.deepEqual(dialog.pendingWrites(), [], 'Opting in alone never changes the lock');
dialog.form.lockoutEnabled = false;
assert.deepEqual(dialog.pendingWrites(), [{ action: 'set_param', value: '3:0,0,0,0' }]);
await dialog.save();
state.ops = [
  {
    action: 'set_param',
    payload: { value: '3:0,0,0,0' },
    state: 'parked',
    lastError: 'Unsupported',
  },
];
await vue.nextTick();
assert.match(notices.at(-1).caption, /Unsupported/);
dialog.open.value = true;
await vue.nextTick();
assert.equal(dialog.tryLockout.value, false, 'Override must be deliberately selected each time');
const beforeRefresh = requests.length;
await dialog.refreshCapabilities();
assert.equal(requests.length, beforeRefresh + 1);
const request = requests.at(-1);
assert.equal(request.action, 'read_features');
state.ops = [{ action: 'read_features', payload: { value: 'older-refresh' }, state: 'done' }];
await vue.nextTick();
assert.equal(dialog.busy.value, true, 'An earlier success cannot settle a new refresh');
state.ops = [{ action: 'read_features', payload: { value: request.value }, state: 'pending' }];
await vue.nextTick();
await dialog.refreshCapabilities();
assert.equal(requests.length, beforeRefresh + 1, 'Do not queue duplicate pending refreshes');
lock.featureValue = (1n << 93n).toString(16);
state.ops[0].state = 'done';
await vue.nextTick();
assert.equal(dialog.busy.value, false);
assert.equal(dialog.open.value, true, 'Keep the dialog open to see newly refreshed capabilities');
assert.equal(dialog.supportsLockout.value, true);
assert.equal(notices.at(-1).message, 'Capabilities refreshed');
scope.stop();
console.log('Lockout encoding, validation, capability gating, form and settlement checks passed');
