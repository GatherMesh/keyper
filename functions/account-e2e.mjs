// End-to-end check for the deleteMyAccount callable, against the emulators only
// (a demo- project id can never reach production). After `npm run build`:
//   firebase emulators:exec --project demo-keyper --only auth,firestore,functions "node functions/account-e2e.mjs"
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const PROJECT = 'demo-keyper';
const { port } = JSON.parse(readFileSync(new URL('../firebase.json', import.meta.url))).emulators.functions;
const callableUrl = `http://127.0.0.1:${port}/${PROJECT}/australia-southeast1/deleteMyAccount`;
assert.ok(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST, 'emulators only');
initializeApp({ projectId: PROJECT });
const db = getFirestore();
const auth = getAuth();
const PW = 'correct-horse';

async function admin(id, orgId, role) {
  await auth.createUser({ uid: id, email: `${id}@example.com`, password: PW });
  await db.doc(`admins/${id}`).set({ id, orgId, role, admin: true, superadmin: role === 'Owner', code: '123456' });
}
async function call(id) {
  const r = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=x`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `${id}@example.com`, password: PW, returnSecureToken: true }) },
  );
  const { idToken } = await r.json();
  const res = await fetch(callableUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${idToken}` },
    body: JSON.stringify({ data: {} }),
  });
  return res.json();
}
const exists = async (path) => (await db.doc(path).get()).exists;
const hasUser = (id) => auth.getUser(id).then(() => true, () => false);

// org1: sole Owner + an Operator, with nested data. org2: two Owners.
await db.doc('orgs/org1').set({ name: 'One', ownerUid: 'a' });
await db.doc('orgs/org1/locks/l1').set({ name: 'Front' });
await db.doc('orgs/org1/lockState/l1/attempts/x').set({ n: 1 });
await db.doc('orgs/org2').set({ name: 'Two', ownerUid: 'c' });
await db.doc('orgs/org2/locks/l2').set({ name: 'Back' });
await admin('a', 'org1', 'Owner');
await admin('b', 'org1', 'Operator');
await admin('c', 'org2', 'Owner');
await admin('d', 'org2', 'Owner');
await db.doc('admins/p').set({ id: 'p', orgId: 'org1', role: 'Owner', platformAdmin: true });
await auth.createUser({ uid: 'p', email: 'p@example.com', password: PW });

// Platform admin is refused.
assert.equal((await call('p')).error?.status, 'FAILED_PRECONDITION');

// A co-owner leaves: only they go.
assert.deepEqual((await call('c')).result, { orgDeleted: false });
assert.equal(await exists('admins/c'), false);
assert.equal(await hasUser('c'), false);
assert.equal(await exists('orgs/org2/locks/l2'), true);
assert.equal(await exists('admins/d'), true);

// Staff leave: org untouched.
await admin('e', 'org2', 'Operator');
assert.deepEqual((await call('e')).result, { orgDeleted: false });
assert.equal(await exists('orgs/org2'), true);

// Now the last Owner of org2 goes: whole tenant, nested data and all.
assert.deepEqual((await call('d')).result, { orgDeleted: true });
assert.equal(await exists('orgs/org2'), false);
assert.equal(await exists('orgs/org2/locks/l2'), false);
assert.equal(await hasUser('d'), false);
// Other tenants are untouched.
assert.equal(await exists('orgs/org1/locks/l1'), true);
assert.equal(await exists('admins/b'), true);

// org1's only real Owner goes: the parked platform admin neither keeps the org
// alive nor goes down with it; the Operator's account does.
assert.deepEqual((await call('a')).result, { orgDeleted: true });
assert.equal(await exists('orgs/org1/lockState/l1/attempts/x'), false);
assert.equal(await hasUser('b'), false);
assert.equal(await exists('admins/p'), true);
assert.equal(await hasUser('p'), true);

// Anonymous / no token.
const anon = await fetch(callableUrl, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: {} }),
});
assert.equal((await anon.json()).error?.status, 'UNAUTHENTICATED');
console.log('account-e2e ok');
