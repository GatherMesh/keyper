// Run: node scripts/check-monthly-codes.mjs (no Firebase connection or lock writes).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { parse, compileScript } from '@vue/compiler-sfc';
import * as vue from 'vue';

const saved = [];
const service = {};
const imports = {
  'firebase/firestore': {
    collection: () => ({}),
    doc: () => ({ id: `code-${saved.length}` }),
    setDoc: async (_ref, code) => saved.push(code),
    Timestamp: { now: () => 123 },
  },
  './firebase': { orgRef: () => ({}) },
  './provisioning': {
    generateCode: (length) => '0'.repeat(length - 1) + '1',
    provisionAccessCode: async () => {},
  },
};
const transpile = (source) =>
  ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
new Function(
  'require',
  'exports',
  transpile(readFileSync(new URL('../src/services/access-codes.ts', import.meta.url), 'utf8')),
)((name) => imports[name], service);

const { monthlyCodeInputs } = service;
const defaults = monthlyCodeInputs('2026-10', '2026-10', ['front']);
assert.equal(defaults[0].name, 'October 2026');
assert.equal(defaults[0].code.length, 6);
for (const length of [4, 5, 6, 7, 8, 9]) {
  const codes = monthlyCodeInputs(
    '2026-12',
    '2027-01',
    ['front'],
    ['cottage'],
    length,
    ' CT Cottage ',
  );
  assert.deepEqual(
    codes.map((code) => [code.name, code.start, code.end]),
    [
      ['CT Cottage - December 2026', '2026-12-01T00:00', '2027-01-01T00:00'],
      ['CT Cottage - January 2027', '2027-01-01T00:00', '2027-02-01T00:00'],
    ],
  );
  for (const code of codes) {
    assert.equal(code.code.length, length);
    assert.equal(service.validateCodeValue(code.code), null);
    assert.deepEqual(code.lockIds, ['front']);
    assert.deepEqual(code.zoneIds, ['cottage']);
  }
}
for (const length of [3, 10, 4.5, NaN, Infinity, '4']) {
  assert.throws(() => monthlyCodeInputs('2026-10', '2026-10', ['front'], [], length), /4–9/);
}
assert.equal(
  monthlyCodeInputs('2026-10', '2026-10', ['front'], [], 4, '  ')[0].name,
  'October 2026',
);

// Exercise the actual dialog's submission to catch missing UI-to-service wiring.
const { descriptor } = parse(
  readFileSync(new URL('../src/components/AccessCodeDialog.vue', import.meta.url), 'utf8'),
);
const componentImports = {
  vue: { ...vue, useModel: () => vue.ref(false) },
  quasar: { useQuasar: () => ({ notify() {} }) },
  '@/stores/data': { useDataStore: () => ({ locks: [{ id: 'front', adopted: true }] }) },
  '@/services/access-codes': service,
  '@/services/provisioning': imports['./provisioning'],
  '@/services/access-hours': { describeAccessHours: () => '' },
  '@/components/LockPicker.vue': {},
  '@/components/AccessHoursDialog.vue': {},
};
const component = {};
new Function(
  'require',
  'exports',
  transpile(compileScript(descriptor, { id: 'monthly-check' }).content),
)((name) => componentImports[name], component);
const dialog = component.default.setup({}, { expose() {} });
dialog.open.value = true;
await vue.nextTick();
dialog.mode.value = 'monthly';
dialog.fromMonth.value = '2026-10';
dialog.toMonth.value = '2026-11';
dialog.selectedLocks.value = ['front'];
dialog.selectedZones.value = ['cottage'];
dialog.namePrefix.value = 'CT Cottage';
dialog.codeLength.value = 4;
assert.equal(dialog.canSubmit.value, true);
assert.match(dialog.batchHint.value, /4-digit/);
assert.equal(dialog.nameMonth.value, 'October 2026');
await dialog.submit();
assert.deepEqual(
  saved.map((code) => code.name),
  ['CT Cottage - October 2026', 'CT Cottage - November 2026'],
);
assert.ok(saved.every((code) => code.code.length === 4 && code.zoneIds[0] === 'cottage'));
assert.equal(dialog.open.value, false);
await vue.nextTick();
dialog.open.value = true;
await vue.nextTick();
assert.equal(dialog.namePrefix.value, '');
assert.equal(dialog.codeLength.value, 6);
console.log('Monthly code checks passed');
