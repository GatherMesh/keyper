// End-to-end OTA test against a REAL gateway on the fleet backend.
//
//   cd functions && node ota-e2e.mjs --gateway <gatewayId> [--org <orgId>] [--skip-rollback] [--keep]
//
// Proves the whole OTA path, not just the download:
//   1. upgrade  — builds the current source as a throwaway version, publishes it
//                 (Storage + firmware catalog), pins the gateway, and waits for the
//                 gateway to report it is RUNNING that version (so: pin noticed via
//                 /gateway-config, image downloaded, MD5 verified, rebooted, came
//                 back, confirmed itself on its first heartbeat).
//   2. rollback — builds a deliberately broken image (-DOTA_SELFTEST_CRASH aborts in
//                 setup), publishes + pins it, and waits for the gateway to report
//                 back on the GOOD version with `fwFailed` set and the pin cleared —
//                 the bootloader rollback + ota_guard reporting path.
//   3. restore  — pins the version the gateway started on (if still catalogued),
//                 waits for it, then deletes the throwaway images.
//
// Needs: platformio (pio) on PATH, gateway/include/config.h present (it is edited
// to set FW_VERSION for each build and restored afterwards), and Google application
// default credentials for the project (`gcloud auth application-default login`).
// Takes 15–40 minutes: each pin is picked up on the gateway's next config refresh
// (≤5 min) and the rollback phase adds a flash + crash + reboot cycle.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

const here = dirname(fileURLToPath(import.meta.url));
const gatewayDir = resolve(here, '../gateway');
const configH = resolve(gatewayDir, 'include/config.h');
const projectId = process.env.FIREBASE_PROJECT;
if (!projectId) throw new Error('Set FIREBASE_PROJECT to the intended test project');
const bucketName = process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.firebasestorage.app`;

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
const gatewayId = opt('--gateway');
if (!gatewayId) {
  console.error('usage: node ota-e2e.mjs --gateway <gatewayId> [--org <orgId>] [--skip-rollback] [--keep]');
  process.exit(2);
}

const PIN_TIMEOUT_MS = 15 * 60_000; // config refresh (≤5 min) + download + reboot + heartbeat
const POLL_MS = 10_000;

initializeApp({ projectId, storageBucket: bucketName });
const root = getFirestore();
const bucket = getStorage().bucket();

const log = (...m) => console.log(new Date().toISOString().slice(11, 19), ...m);
const assert = (cond, msg) => {
  if (!cond) throw new Error(`FAIL: ${msg}`);
};

// ── helpers ──────────────────────────────────────────────────────────────────

// Gateways live under orgs/{org}/gateways/{id}. --org skips the scan.
async function findGateway() {
  const orgs = opt('--org') ? [opt('--org')] : (await root.collection('orgs').select().get()).docs.map((d) => d.id);
  for (const org of orgs) {
    const ref = root.doc(`orgs/${org}/gateways/${gatewayId}`);
    if ((await ref.get()).exists) return ref;
  }
  assert(false, `gateway ${gatewayId} not found in org(s) ${orgs.join(', ')}`);
}

const origConfig = readFileSync(configH, 'utf8');
const currentVersion = /#define FW_VERSION "([^"]*)"/.exec(origConfig)?.[1];
assert(currentVersion, `could not read FW_VERSION from ${configH}`);
const restoreConfig = () => writeFileSync(configH, origConfig);

function build(board, version, extraFlags = '') {
  writeFileSync(configH, origConfig.replace(/#define FW_VERSION "[^"]*"/, `#define FW_VERSION "${version}"`));
  log(`building ${board} as ${version}${extraFlags ? ` (${extraFlags})` : ''}…`);
  try {
    execFileSync('pio', ['run', '-e', board], {
      cwd: gatewayDir,
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, PLATFORMIO_BUILD_FLAGS: extraFlags },
    });
  } finally {
    restoreConfig();
  }
  const bin = resolve(gatewayDir, `.pio/build/${board}/firmware.bin`);
  const bytes = readFileSync(bin);
  const header = bytes[0];
  assert(header === 0xe9, `not an ESP image (magic ${header.toString(16)})`);
  return { bin, md5: createHash('md5').update(bytes).digest('hex'), size: statSync(bin).size };
}

async function publish(board, version, built) {
  const object = `firmware/${board}/${version}.bin`;
  await bucket.upload(built.bin, { destination: object });
  await root.doc(`firmware/${board}__${version}`).set({
    board,
    version,
    object,
    md5: built.md5,
    size: built.size,
    createdAt: FieldValue.serverTimestamp(),
    notes: 'ota-e2e (throwaway)',
  });
  log(`published ${board}__${version} (${built.size} bytes, md5 ${built.md5})`);
  return object;
}

async function unpublish(board, version, object) {
  await root.doc(`firmware/${board}__${version}`).delete();
  await bucket.file(object).delete({ ignoreNotFound: true });
}

const fmt = (d) =>
  `fw=${d.fw ?? '—'} target=${d.fwTarget ?? '—'} failed=${d.fwFailed?.version ?? '—'} ` +
  `seen=${d.lastSeen?.toDate().toISOString().slice(11, 19) ?? '—'} up=${d.up ?? '—'}`;

async function waitFor(ref, label, pred, timeoutMs = PIN_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  for (;;) {
    const d = (await ref.get()).data() ?? {};
    const line = fmt(d);
    if (line !== last) log(`  ${line}`);
    last = line;
    if (pred(d)) return d;
    assert(Date.now() < deadline, `${label}: timed out after ${timeoutMs / 60_000} min — last: ${line}`);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

// ── test ─────────────────────────────────────────────────────────────────────

const ref = await findGateway();
const start = (await ref.get()).data();
const board = start.board;
assert(['esp32-c3', 'esp32-wroom', 'esp32-c6'].includes(board), `gateway reports board "${board}"`);
assert(start.fw, 'gateway has not reported a firmware version yet');
const seenAgoMs = Date.now() - (start.lastSeen?.toMillis() ?? 0);
assert(seenAgoMs < 10 * 60_000, `gateway last seen ${Math.round(seenAgoMs / 60_000)} min ago — is it online?`);
log(`gateway ${gatewayId} (${ref.path}) board=${board}`);
log(`  ${fmt(start)}`);

const stamp = new Date().toISOString().replace(/\D/g, '').slice(2, 12); // yymmddHHMM
const goodVersion = `e2e-${stamp}-ok`;
const badVersion = `e2e-${stamp}-bad`;
const published = [];
// Undo everything this run put in place: pin + throwaway images. Runs on PASS, FAIL
// and Ctrl-C — a published-but-broken image left behind would keep getting served.
let cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  restoreConfig();
  if (flag('--keep')) return log(`--keep: leaving ${published.map(([v]) => v).join(', ')} published`);
  const d = (await ref.get()).data() ?? {};
  if (published.some(([v]) => v === d.fwTarget)) await ref.update({ fwTarget: FieldValue.delete() });
  for (const [v, object] of published) await unpublish(board, v, object).then(() => log(`cleaned up ${v}`));
}
process.on('SIGINT', () => cleanup().finally(() => process.exit(130)));

try {
  // 1. upgrade
  log('── 1. upgrade ──');
  const good = build(board, goodVersion);
  published.push([goodVersion, await publish(board, goodVersion, good)]);
  await ref.update({ fwTarget: goodVersion, fwFailed: FieldValue.delete() });
  log(`pinned ${goodVersion}; waiting for the gateway to run it…`);
  const onGood = await waitFor(ref, 'upgrade', (d) => d.fw === goodVersion);
  assert(onGood.fwTarget === goodVersion, 'pin changed underneath the test');
  assert(!onGood.fwFailed, `unexpected fwFailed ${onGood.fwFailed?.version}`);
  // Proves it stayed up after confirming (and didn't hit the rollback deadline).
  await waitFor(ref, 'post-upgrade heartbeat', (d) => d.lastSeen.toMillis() > onGood.lastSeen.toMillis(), 5 * 60_000);
  log(`✓ upgraded ${start.fw} → ${goodVersion} and is heartbeating`);

  // 2. rollback
  if (!flag('--skip-rollback')) {
    log('── 2. rollback ──');
    const bad = build(board, badVersion, '-DOTA_SELFTEST_CRASH');
    published.push([badVersion, await publish(board, badVersion, bad)]);
    await ref.update({ fwTarget: badVersion });
    log(`pinned ${badVersion} (crashes in setup); waiting for the rollback report…`);
    const rolled = await waitFor(ref, 'rollback', (d) => d.fwFailed?.version === badVersion);
    assert(rolled.fw === goodVersion, `expected to be back on ${goodVersion}, running ${rolled.fw}`);
    assert(rolled.fwTarget === undefined, `pin should be cleared, still ${rolled.fwTarget}`);
    log(`✓ ${badVersion} rolled back to ${goodVersion}, reported, unpinned`);
  }

  // 3. restore
  log('── 3. restore ──');
  const origCatalogued = (await root.doc(`firmware/${board}__${start.fw}`).get()).exists;
  if (origCatalogued) {
    await ref.update({ fwTarget: start.fw });
    await waitFor(ref, 'restore', (d) => d.fw === start.fw);
    await ref.update({ fwTarget: start.fwTarget ?? FieldValue.delete() });
    log(`✓ restored ${start.fw}`);
  } else {
    log(`${start.fw} is not in the catalog — leaving the gateway on ${goodVersion} (same source, test version string)`);
    const keep = published.findIndex(([v]) => v === goodVersion);
    if (keep >= 0) published.splice(keep, 1); // keep its catalog entry so the UI stays consistent
  }
  log('PASS');
} finally {
  await cleanup();
}
