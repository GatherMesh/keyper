// One-off: move a single-tenant Keyper database under orgs/{orgId}/….
//
//   cd functions && npm run build
//   node migrate-orgs.mjs --dry-run            # report only
//   node migrate-orgs.mjs [--org-id <id>]      # move (default id: auto)
//
// Needs Admin SDK credentials (GOOGLE_APPLICATION_CREDENTIALS or `gcloud auth
// application-default login`) and FIREBASE_CONFIG/GCLOUD_PROJECT for the
// project, e.g.  GCLOUD_PROJECT=your-project-id node migrate-orgs.mjs
//
// Sequence: deploy rules + indexes + functions FIRST (new paths), then run this.
// Gateways 401 between the deploy and the move (their key's path has no org).
//
// What moves (copy + delete, batched):  config/*, wifiNetworks, apiKeys,
// zones, bookings, users, accessCodes, accessCards, logs, gateways (meta only),
// lockSecrets, lockState (+attempts), locks.  meta/seed becomes the org doc;
// admins/{uid} gain `orgId` in place.  NOT moved (transient/prunable):
// locks/*/opCancels|opRetries|settingsRequests, gateways/*/logs — they're
// deleted so stale requests don't re-fire under the new triggers.
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const orgIdArg = args[args.indexOf('--org-id') + 1];

initializeApp();
const db = getFirestore();

const COLLECTIONS = [
  'config', 'wifiNetworks', 'apiKeys', 'zones', 'bookings', 'users', 'accessCodes',
  'accessCards', 'logs', 'gateways', 'lockSecrets', 'lockState', 'locks',
];
const SUBCOLLECTIONS = { lockState: ['attempts'] };
const DROP_SUBCOLLECTIONS = { locks: ['opCancels', 'opRetries', 'settingsRequests'], gateways: ['logs'] };

let batch = db.batch();
let pending = 0;
let moved = 0;
async function op(fn) {
  if (dryRun) return;
  fn(batch);
  if (++pending >= 400) await flush();
}
async function flush() {
  if (pending) await batch.commit();
  batch = db.batch();
  pending = 0;
}

async function moveCollection(src, dst, subs = [], drops = []) {
  const snap = await src.get();
  for (const d of snap.docs) {
    await op((b) => b.set(dst.doc(d.id), d.data()));
    await op((b) => b.delete(d.ref));
    moved++;
    for (const sub of subs) await moveCollection(d.ref.collection(sub), dst.doc(d.id).collection(sub));
    for (const sub of drops) {
      const s = await d.ref.collection(sub).get();
      for (const x of s.docs) await op((b) => b.delete(x.ref));
    }
  }
  console.log(`  ${src.path} → ${dst.path}: ${snap.size} docs`);
}

const admins = await db.collection('admins').get();
const owner =
  admins.docs.find((d) => d.get('superadmin') === true || d.get('role') === 'Owner') ?? admins.docs[0];
if (!owner) throw new Error('no admins/* doc — nothing to own the org');
const seed = (await db.doc('meta/seed').get()).data() ?? {};
const orgRef = orgIdArg ? db.collection('orgs').doc(orgIdArg) : db.collection('orgs').doc();
console.log(`${dryRun ? '[dry-run] ' : ''}org ${orgRef.id} "${seed.org ?? ''}" owner ${owner.id} (${owner.get('email')})`);

await op((b) =>
  b.set(orgRef, {
    name: seed.org ?? 'Keyper',
    ownerUid: owner.id,
    timezone: 'Australia/Brisbane',
    createdAt: FieldValue.serverTimestamp(),
  }),
);
for (const a of admins.docs) await op((b) => b.update(a.ref, { orgId: orgRef.id }));
console.log(`  admins: ${admins.size} bound to org`);

for (const name of COLLECTIONS) {
  await moveCollection(
    db.collection(name),
    orgRef.collection(name),
    SUBCOLLECTIONS[name] ?? [],
    DROP_SUBCOLLECTIONS[name] ?? [],
  );
}
for (const id of ['seed', 'auth']) await op((b) => b.delete(db.doc(`meta/${id}`)));
await flush();
console.log(`${dryRun ? 'would move' : 'moved'} ${moved} docs`);
