// Emulators only; outgoing email is intercepted, never delivered.
// firebase emulators:exec --project demo-keyper --only firestore "node functions/dst-e2e.mjs"
import assert from 'node:assert/strict';
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'emulators only');
process.env.GCLOUD_PROJECT = 'demo-keyper';
const { root, withOrg } = await import('./lib/config.js');
const { runDstWarnings } = await import('./lib/dst.js');
const { runDailyBatterySweep } = await import('./lib/battery.js');
const { app } = await import('./lib/api.js');
const { Timestamp } = await import('firebase-admin/firestore');
const org = 'dst-test';
await root.doc(`orgs/${org}`).set({ name: 'DST test site', timezone: 'Australia/Sydney' });
await root
  .doc(`orgs/${org}/config/resend`)
  .set({ apiKey: 'test-only', fromAddress: 'test@example.com' });
for (const [id, data] of Object.entries({
  owner: { role: 'Owner', email: 'owner@example.com' },
  duplicate: { admin: true, email: 'OWNER@example.com' },
  operator: { role: 'Operator', email: 'operator@example.com' },
  guest: { role: 'Guest', email: 'guest@example.com' },
  other: { orgId: 'other-site', admin: true, email: 'other@example.com' },
}))
  await root.doc(`admins/dst-${id}`).set({ orgId: org, ...data });
const realFetch = globalThis.fetch;
const deliveries = [];
let rejectOperator = true;
globalThis.fetch = async (url, options) => {
  if (url !== 'https://api.resend.com/emails') return realFetch(url, options);
  const body = JSON.parse(options.body);
  assert.match(options.headers['Idempotency-Key'], /^dst-[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(body).sort(), ['from', 'subject', 'text', 'to']);
  if (body.to[0] === 'operator@example.com' && rejectOperator)
    return new Response('', { status: 503 });
  deliveries.push(body);
  return Response.json({ id: `email-${deliveries.length}` });
};
try {
  const warn = (date) => withOrg(org, () => runDstWarnings(new Date(date)));
  assert.deepEqual(await warn('2026-10-01T21:00:00Z'), { sent: 0 }); // Oct 2, only two days away
  assert.deepEqual(await warn('2026-09-30T21:00:00Z'), { sent: 0 }); // 07:00 Oct 1
  await assert.rejects(warn('2026-10-01T00:00:00Z'), /1 recipient/);
  assert.equal(deliveries.length, 1);
  rejectOperator = false;
  assert.deepEqual(await warn('2026-10-01T01:00:00Z'), { sent: 1 });
  assert.deepEqual(await warn('2026-10-01T02:00:00Z'), { sent: 0 });
  assert.deepEqual(deliveries.map((x) => x.to[0]).sort(), [
    'operator@example.com',
    'owner@example.com',
  ]);
  await root.doc('orgs/dst-no-mail').set({ timezone: 'Australia/Sydney' });
  assert.match(
    (await withOrg('dst-no-mail', () => runDstWarnings(new Date('2026-10-01T00:00:00Z')))).skipped,
    /Resend/,
  );

  // 03:00 is skipped by Helsinki's spring transition. The 04:00 tick still queues once.
  await root.doc('orgs/dst-helsinki').set({ timezone: 'Europe/Helsinki' });
  await root.doc('orgs/dst-helsinki/locks/AA:BB').set({ adopted: true });
  const sweep = (date) => withOrg('dst-helsinki', () => runDailyBatterySweep(new Date(date)));
  assert.match((await sweep('2026-03-29T00:00:00Z')).skipped, /before/);
  assert.equal((await sweep('2026-03-29T01:00:00Z')).queued, 1);
  assert.match((await sweep('2026-03-29T02:00:00Z')).skipped, /already/);
  assert.equal(
    (await root.doc('orgs/dst-helsinki/lockState/AA:BB').get()).get('ops')[0].action,
    'read_battery',
  );

  // Real job endpoint returns the site's current offset, including when no job is available.
  await root.doc(`orgs/${org}/apiKeys/test`).set({ key: 'dst-test-key' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const { timezoneOffsetMinutes } = await import('./lib/timezone.js');
    const request = () =>
      realFetch(`http://127.0.0.1:${server.address().port}/jobs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gateway-id': 'dst-gw',
          'x-gateway-key': 'dst-test-key',
        },
        body: JSON.stringify({ sightings: [{ mac: 'AA:BB:CC:DD:EE:FF', rssi: -40 }] }),
      });
    let response = await request();
    assert.equal(response.status, 200, await response.clone().text());
    const empty = await response.json();
    assert.equal(empty.utcOffsetMinutes, timezoneOffsetMinutes('Australia/Sydney'));
    await root.doc(`orgs/${org}/lockState/AA:BB:CC:DD:EE:FF`).set({
      lockId: 'AA:BB:CC:DD:EE:FF',
      status: 'pending',
      availableAt: Timestamp.fromMillis(0),
      candidates: ['dst-gw'],
      sightings: { 'dst-gw': { rssi: -40, at: Timestamp.now() } },
      ops: [
        {
          opId: 'period',
          action: 'ensure_passcode',
          state: 'pending',
          payload: {
            value: '123456',
            validFrom: Timestamp.fromDate(new Date('2026-10-03T15:00:00Z')),
            validTo: Timestamp.fromDate(new Date('2026-10-03T17:00:00Z')),
          },
        },
      ],
    });
    response = await request();
    assert.equal(response.status, 200, await response.clone().text());
    const data = await response.json();
    assert.equal(data.jobs.length, 1);
    assert.equal(data.jobs[0].utcOffsetMinutes, data.utcOffsetMinutes);
    assert.equal(data.jobs[0].ops[0].payload.validFromOffsetMinutes, 600);
    assert.equal(data.jobs[0].ops[0].payload.validToOffsetMinutes, 660);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
} finally {
  globalThis.fetch = realFetch;
  for (const id of [org, 'dst-no-mail', 'dst-helsinki'])
    await root.recursiveDelete(root.doc(`orgs/${id}`));
  const admins = await root.collection('admins').get();
  await Promise.all(admins.docs.filter((d) => d.id.startsWith('dst-')).map((d) => d.ref.delete()));
}
console.log('dst-e2e OK (emails mocked)');
