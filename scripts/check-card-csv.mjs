// Run: node scripts/check-card-csv.mjs (no Firebase connection or lock writes).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { parse, compileScript } from '@vue/compiler-sfc';
import * as vue from 'vue';

const saved = [];
const provisioned = [];
const timeoutModule = {};
new Function(
  'exports',
  ts.transpileModule(
    readFileSync(new URL('../src/utils/with-timeout.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText,
)(timeoutModule);
const imports = {
  'firebase/firestore': {
    collection: () => ({}),
    doc: (...args) => ({ id: args.length === 3 ? args[2] : `card-${saved.length}` }),
    getDocsFromServer: async () => ({ docs: saved.map((c) => ({ id: c.id, data: () => c })) }),
    setDoc: async (_ref, card) => saved.push(card),
    Timestamp: { now: () => 123 },
  },
  './firebase': { orgRef: () => ({}) },
  './provisioning': { provisionAccessCard: async (card) => provisioned.push(card) },
  '@/utils/with-timeout': { withTimeout: (operation) => timeoutModule.withTimeout(operation, 10) },
};
const source = readFileSync(new URL('../src/services/access-cards.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const service = {};
new Function('require', 'exports', outputText)((name) => {
  assert.ok(name in imports, `Unexpected import: ${name}`);
  return imports[name];
}, service);
const { parseCardCsv } = service;
const locks = [
  { id: 'front', name: 'Front Door', adopted: true },
  { id: 'store', name: 'Store, Room', adopted: true },
  { id: 'static', name: 'Padlock', static: true },
  { id: 'new', name: 'Unadopted', adopted: false },
];
const header = 'Card Name,Card UID,Locks (Semi-Colon Separated)\r\n';
const cards = parseCardCsv(
  '\uFEFF' +
    header +
    '"Doe, ""Jane""",04:A3:9F:2C,"Front Door; Store, Room;Front Door"\r\n' +
    '\r\n"Spare\ncard",00042,Front Door',
  locks,
);
assert.deepEqual(cards, [
  { name: 'Doe, "Jane"', uid: 0x04a39f2c, lockIds: ['front', 'store'] },
  { name: 'Spare\ncard', uid: 42, lockIds: ['front'] },
]);
assert.deepEqual(parseCardCsv('Locks,Card UID,Card Name\nFront Door,0xFFFFFFFF,Max', locks), [
  { name: 'Max', uid: 0xffffffff, lockIds: ['front'] },
]);
const incompleteRows = ',invalid,Missing\nName, ,Missing\nName,42,"  "\n" ",42,Front Door\n,,\n';
assert.deepEqual(parseCardCsv(header + incompleteRows, locks), []);
assert.deepEqual(parseCardCsv(header, locks), []);
assert.deepEqual(parseCardCsv(header + ',,\n', locks), []);
assert.deepEqual(parseCardCsv(header + incompleteRows + 'Complete,42,Front Door', locks), [
  { name: 'Complete', uid: 42, lockIds: ['front'] },
]);
assert.deepEqual(
  parseCardCsv('Locks,Card Name,Card UID\n,Name,42\nFront Door,,42\nFront Door,Name,', locks),
  [],
);
for (const [text, message] of [
  ['', /headers/],
  [header + 'Name,42', /three columns/],
  ...['0', '4294967296', 'invalid', '123456789A'].map((uid) => [
    header + `Name,${uid},Front Door`,
    /UID/,
  ]),
  [header + 'Name,42,Missing', /unknown/],
  [header + 'Name,42,Padlock', /cannot accept/],
  [header + 'Name,42,Unadopted', /cannot accept/],
  [header + 'Name,42,Front Door;', /empty entries/],
  [header + 'Name,42,Front Door\nOther,0x2A,Front Door', /Duplicate/],
  [header + '"Unclosed,42,Front Door', /unclosed/],
  [header + '"Name"oops,42,Front Door', /unexpected/],
]) {
  assert.throws(() => parseCardCsv(text, locks), message);
}
assert.throws(
  () =>
    parseCardCsv(header + 'Name,42,Front Door', [...locks, { id: 'other', name: 'Front Door' }]),
  /ambiguous/,
);
assert.equal(saved.length, 0, 'Validation must never write cards');
const window = { start: '2026-10-02T09:00', end: '2026-10-03T17:00', accessHoursId: null };
// Exercise the actual dialog's validation and submission, with only I/O mocked.
const data = vue.reactive({ locks, accessCards: [], accessHours: [] });
const { descriptor } = parse(
  readFileSync(new URL('../src/components/AccessCardDialog.vue', import.meta.url), 'utf8'),
);
const componentCode = ts.transpileModule(compileScript(descriptor, { id: 'csv-check' }).content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const component = {};
const componentImports = {
  vue: { ...vue, useModel: () => vue.ref(true) },
  quasar: { useQuasar: () => ({ notify() {} }) },
  '@/stores/data': { useDataStore: () => data },
  '@/services/access-cards': service,
  '@/services/access-hours': { describeAccessHours: () => '' },
  '@/components/AccessHoursDialog.vue': {},
  '@/components/LockPicker.vue': {},
};
new Function('require', 'exports', componentCode)((name) => {
  assert.ok(name in componentImports, `Unexpected import: ${name}`);
  return componentImports[name];
}, component);
const dialog = component.default.setup({}, { expose() {} });
dialog.open.value = false;
await vue.nextTick();
dialog.open.value = true;
await vue.nextTick();
dialog.mode.value = 'csv';
await vue.nextTick();
assert.match(dialog.tag.value, /^Import /);
dialog.tag.value = '  Staff November 2026  ';
dialog.csvText.value = header + incompleteRows;
assert.equal(dialog.error.value, '');
assert.equal(dialog.canSubmit.value, false, 'No writes when every row is skipped');
await dialog.submit();
assert.equal(saved.length, 0);
dialog.csvText.value =
  '\uFEFF' +
  header +
  incompleteRows +
  '"Doe, ""Jane""",04:A3:9F:2C,"Front Door; Store, Room"\n"Spare\ncard",42,Front Door';
dialog.schedule.value = 'custom';
dialog.startDate.value = '2026-10-02';
dialog.startTime.value = '09:00';
dialog.endDate.value = '2026-10-01';
dialog.endTime.value = '17:00';
assert.equal(dialog.canSubmit.value, false, 'Reject a reversed window');
dialog.endDate.value = '2026-10-03';
assert.equal(dialog.canSubmit.value, true);
imports['firebase/firestore'].setDoc = async (_ref, card) => {
  saved.push(card);
  data.accessCards.push(card);
};
await dialog.submit();
assert.equal(saved.length, 2);
for (const [i, card] of saved.entries()) {
  assert.deepEqual(card.lockIds, cards[i].lockIds);
  assert.equal(card.uid, cards[i].uid);
  assert.equal(card.name, cards[i].name);
  assert.equal(card.start, window.start);
  assert.equal(card.end, window.end);
  assert.equal(card.accessHoursId, null);
  assert.equal(card.tag, 'Staff November 2026');
  assert.equal(provisioned[i], card, 'Provision every imported card with its shared time window');
}
assert.equal(dialog.open.value, false);
assert.equal(dialog.importProgress.value, '2 of 2 ready');
await dialog.submit();
assert.equal(saved.length, 2, 'Retry reuses matching saved cards');
assert.equal(provisioned.length, 4, 'Retry repairs their lock intent');
const input = { ...cards[0], ...window };
await assert.rejects(
  service.importAccessCards(
    [
      { ...input, uid: 99 },
      { ...input, end: '2026-10-04T17:00' },
    ],
    () => {},
  ),
  /different details/,
);
assert.equal(saved.length, 2, 'A conflict rejects the whole plan before any writes');
// A failure after saving a card must stop the batch and prevent an unsafe retry.
data.accessCards.length = 0;
const provision = imports['./provisioning'].provisionAccessCard;
imports['./provisioning'].provisionAccessCard = async () => {
  throw new Error('Offline');
};
await dialog.submit();
assert.equal(saved.length, 2, 'Stop at the failing card without duplicating it');
assert.match(dialog.csvImportError.value, /Import stopped.*Offline.*resumed/);
assert.equal(dialog.canSubmit.value, false);
assert.equal(dialog.saving.value, false);
imports['./provisioning'].provisionAccessCard = provision;
const save = imports['firebase/firestore'].setDoc;
let finishWrite;
imports['firebase/firestore'].setDoc = (ref, card) =>
  new Promise((resolve) => {
    finishWrite = async () => {
      await save(ref, card);
      resolve();
    };
  });
const pending = [
  { ...input, uid: 44 },
  { ...input, uid: 45 },
];
await assert.rejects(
  service.importAccessCards(pending, () => {}),
  /server did not respond/,
);
assert.equal(saved.length, 2);
await finishWrite();
await Promise.resolve();
assert.equal(saved.length, 3, 'Only the already-sent write may finish after timeout');
assert.equal(provisioned.length, 4, 'Timed-out operation must not continue provisioning');
imports['firebase/firestore'].setDoc = save;
await service.importAccessCards(pending, () => {});
assert.equal(saved.length, 4, 'Retry completes the remaining cards without duplicates');
assert.deepEqual(
  saved.slice(2).map((c) => c.id),
  ['csv-44', 'csv-45'],
);
// A retry opened later keeps new cards in the original partially imported batch.
await service.importAccessCards(
  [
    { ...input, tag: 'New dialog tag' },
    { ...input, uid: 46, tag: 'New dialog tag' },
  ],
  () => {},
);
assert.equal(saved.at(-1).tag, 'Staff November 2026');

// Bulk paste also requires a tag and persists it on every new card.
dialog.mode.value = 'bulk';
dialog.bulkText.value = '100 First\n101 Second';
dialog.selectedLocks.value = ['front'];
dialog.tag.value = '   ';
assert.equal(dialog.canSubmit.value, false);
dialog.tag.value = '  Pasted cards  ';
await dialog.submit();
assert.deepEqual(
  saved.slice(-2).map((c) => c.tag),
  ['Pasted cards', 'Pasted cards'],
);

// Editing a label preserves it for callers that omit tags and never reissues access.
let updated;
imports['firebase/firestore'].updateDoc = async (_ref, fields) => {
  updated = fields;
};
const existing = saved[0];
const beforeEdit = provisioned.length;
await service.updateAccessCard(existing, { ...input, tag: 'Renamed batch' });
assert.equal(updated.tag, 'Renamed batch');
assert.equal(provisioned.length, beforeEdit);
await service.updateAccessCard(existing, input);
assert.equal(updated.tag, existing.tag);

// Deleting a card must queue revocation before removing its intent document.
const deleteSteps = [];
imports['./provisioning'].revokeAccessCard = async (card, ids) => {
  assert.equal(card, existing);
  assert.deepEqual(ids, existing.lockIds);
  deleteSteps.push('revoke');
};
imports['firebase/firestore'].deleteDoc = async () => {
  deleteSteps.push('delete');
};
await service.deleteAccessCard(existing);
assert.deepEqual(deleteSteps, ['revoke', 'delete']);
imports['./provisioning'].revokeAccessCard = async () => {
  throw new Error('Offline');
};
await assert.rejects(service.deleteAccessCard(existing), /Offline/);
assert.deepEqual(deleteSteps, ['revoke', 'delete'], 'Keep the document when revocation fails');

// Exercise the page's exact tag matching, confirmation snapshot, and failed-delete retry.
const pageData = vue.reactive({
  accessCards: [
    { ...existing, id: 'a', tag: 'Batch' },
    { ...existing, id: 'b', tag: 'Batch' },
    { ...existing, id: 'c', tag: 'Batch extra' },
    { ...existing, id: 'legacy', tag: undefined },
  ],
  accessHours: [],
});
const notices = [];
let confirmation;
let approve;
let failId = 'b';
const deleted = [];
const pageImports = {
  vue,
  quasar: {
    useQuasar: () => ({
      notify: (notice) => notices.push(notice),
      dialog: (options) => {
        confirmation = options;
        return {
          onOk: (callback) => {
            approve = callback;
          },
        };
      },
    }),
  },
  '@/stores/data': { useDataStore: () => pageData },
  '@/services/access-cards': {
    uidToHex: service.uidToHex,
    deleteAccessCard: async (card) => {
      if (card.id === failId) throw new Error('Offline');
      deleted.push(card.id);
      pageData.accessCards = pageData.accessCards.filter((c) => c.id !== card.id);
    },
  },
  '@/services/access-hours': { describeAccessHours: () => '' },
  '@/services/fingerprints': {},
  '@/services/provisioning': {},
  '@/components/AccessCardDialog.vue': {},
  '@/components/ProvisioningSummary.vue': {},
};
const pageDescriptor = parse(
  readFileSync(new URL('../src/pages/AccessCardsPage.vue', import.meta.url), 'utf8'),
).descriptor;
const pageCode = ts.transpileModule(compileScript(pageDescriptor, { id: 'tag-check' }).content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const pageModule = {};
new Function('require', 'exports', pageCode)((name) => {
  assert.ok(name in pageImports, `Unexpected import: ${name}`);
  return pageImports[name];
}, pageModule);
const page = pageModule.default.setup({}, { expose() {} });
assert.equal(page.filteredCards.value.length, 4, 'Legacy cards are visible without a filter');
assert.deepEqual(page.tags.value, ['Batch', 'Batch extra']);
page.confirmDeleteBatch();
assert.equal(confirmation, undefined, 'All cards cannot be bulk-deleted without a tag');
page.selectedTag.value = 'Batch';
assert.deepEqual(
  page.filteredCards.value.map((c) => c.id),
  ['a', 'b'],
);
page.confirmDeleteBatch();
assert.match(confirmation.message, /all 2 cards tagged “Batch”/);
assert.equal(deleted.length, 0, 'Confirmation must precede any revocation');
page.selectedTag.value = 'Batch extra';
approve();
await new Promise((resolve) => setImmediate(resolve));
assert.deepEqual(deleted, ['a'], 'Delete the confirmed snapshot, stop on first error');
assert.equal(page.deleting.value, false);
assert.match(notices.at(-1).message, /Deleted 1 of 2/);
assert.equal(pageData.accessCards.find((c) => c.id === 'b').tag, 'Batch');
failId = '';
page.selectedTag.value = 'Batch';
page.confirmDeleteBatch();
approve();
await new Promise((resolve) => setImmediate(resolve));
assert.deepEqual(deleted, ['a', 'b']);
assert.equal(page.selectedTag.value, '');
assert.deepEqual(
  pageData.accessCards.map((c) => c.id),
  ['c', 'legacy'],
);
console.log('Card CSV, batch tagging, and bulk deletion checks passed');
