// One runnable check for the sighting/candidacy policy (src/backoff.ts sightingUpdate):
//   npm run build && node sighting-check.mjs
import assert from 'node:assert/strict';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { sightingUpdate } from './lib/backoff.js';

const GW = 'gw-1';
const FLOOR = -90;
const now = Timestamp.now();
const ago = (s) => Timestamp.fromMillis(now.toMillis() - s * 1000);
const seen = (at, candidate) => ({
  lockId: 'aa:bb',
  candidates: candidate ? [GW] : [],
  sightings: { [GW]: { rssi: -80, at } },
});

// A weak sighting is recorded (rssi + when) but never makes the gateway a candidate.
let r = sightingUpdate(undefined, GW, -95, FLOOR, now);
assert.equal(r.candidate, false);
assert.deepEqual(r.update, { lastSeen: now, sightings: { [GW]: { rssi: -95, at: now } } });

// At/above the floor: recorded AND joins candidates.
r = sightingUpdate(undefined, GW, -90, FLOOR, now);
assert.equal(r.candidate, true);
assert.ok(r.update.candidates.isEqual(FieldValue.arrayUnion(GW)));

// Debounce: a candidate's entry under CANDIDATE_STALE/2 (2 min) skips the write; older refreshes.
assert.equal(sightingUpdate(seen(ago(60), true), GW, -80, FLOOR, now).update, null);
assert.ok(sightingUpdate(seen(ago(180), true), GW, -80, FLOOR, now).update);

// A sub-floor entry gets the full HEARTBEAT_DEBOUNCE (5 min).
assert.equal(sightingUpdate(seen(ago(180), false), GW, -95, FLOOR, now).update, null);
assert.ok(sightingUpdate(seen(ago(360), false), GW, -95, FLOOR, now).update);

// Dropping below the floor leaves candidates but keeps the sighting on record.
r = sightingUpdate(seen(ago(60), true), GW, -95, FLOOR, now);
assert.equal(r.candidate, true); // still listed this poll, until the removal lands
assert.ok(r.update.candidates.isEqual(FieldValue.arrayRemove(GW)));
assert.deepEqual(r.update.sightings, { [GW]: { rssi: -95, at: now } });

console.log('sighting-check: ok');
