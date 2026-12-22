// Run after building functions: node functions/timezone-check.mjs
import assert from 'node:assert/strict';
import {
  timezoneOffsetMinutes as offset,
  clockChangeInThreeDays as change,
} from './lib/timezone.js';
import { buildDstWarning } from './lib/dst.js';
const at = (s) => new Date(s);
assert.equal(offset('Australia/Brisbane', at('2026-10-04T16:00:00Z')), 600);
assert.equal(offset('Australia/Sydney', at('2026-10-03T15:59:00Z')), 600);
assert.equal(offset('Australia/Sydney', at('2026-10-03T16:00:00Z')), 660);
assert.equal(offset('Australia/Sydney', at('2026-04-04T15:59:00Z')), 660);
assert.equal(offset('Australia/Sydney', at('2026-04-04T16:00:00Z')), 600);
assert.equal(offset('America/New_York', at('2026-03-08T07:00:00Z')), -240);
assert.equal(offset('America/New_York', at('2026-11-01T06:00:00Z')), -300);
assert.equal(offset('Asia/Kathmandu'), 345);
assert.equal(offset('UTC'), 0);
assert.throws(() => offset('Bad/Timezone'), RangeError);
const spring = change('Australia/Sydney', at('2026-10-01T00:00:00Z'));
assert.deepEqual(spring, { at: at('2026-10-03T16:00:00Z'), before: 600, after: 660 });
assert.equal(change('Australia/Sydney', at('2026-09-30T00:00:00Z')), null);
assert.equal(change('Australia/Sydney', at('2026-10-02T00:00:00Z')), null);
assert.equal(change('Australia/Brisbane', at('2026-10-01T00:00:00Z')), null);
assert.deepEqual(change('Australia/Lord_Howe', at('2026-10-01T00:00:00Z')), {
  at: at('2026-10-03T15:30:00Z'),
  before: 630,
  after: 660,
});
assert.deepEqual(change('America/New_York', at('2026-10-29T12:00:00Z')), {
  at: at('2026-11-01T06:00:00Z'),
  before: -240,
  after: -300,
});
const mail = buildDstWarning('Test site', 'Australia/Sydney', spring);
assert.match(mail.subject, /Test site.*3 days.*2026-10-04/);
assert.match(mail.text, /forward 60 minutes/);
assert.match(mail.text, /NOT receive/);
assert.match(mail.text, /03:00 site time/);
assert.match(mail.text, /between the transition and their daily sync/);
console.log('timezone-check OK');
