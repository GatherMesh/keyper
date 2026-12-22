// Self-check for the daily Slack codes message builder. Run after `npm run build`:
//   node slack-check.mjs
import assert from 'node:assert/strict';
import { buildCodesMessage, buildCodesBody } from './lib/slack.js';

const msg = buildCodesMessage(
  [
    {
      name: 'Cleaner',
      code: '4321',
      end: '2026-08-31T17:00',
      locks: [
        { name: 'Front Door', applied: true },
        { name: 'Back Door', applied: false },
      ],
    },
    { name: '', code: '1111', end: null, locks: [] },
  ],
  'Monday 10 August',
);

assert.match(msg, /:key: \*Codes Today\* — Monday 10 August/);
assert.ok(msg.includes('\nFront Door: `4321` (until 2026-08-31 17:00)\n'));
assert.ok(msg.includes('\nBack Door: `4321` (until 2026-08-31 17:00) :hourglass: _not yet on Back Door_\n'));
assert.ok(!msg.includes('Cleaner:'));
assert.match(msg, /Unnamed: `1111`/);
assert.equal(buildCodesBody([
  { name: 'Guest', code: '*0123#', end: null, locks: [{ name: 'Cabin', applied: true }] },
  { name: 'Staff Code', code: '5678', end: null, locks: [] },
]), 'Cabin: `*0123#`\nStaff Code: `5678`');
assert.equal(buildCodesMessage([], 'Monday 10 August').includes('_No active codes._'), true);
// The body must exclude the date line — it's the change detector in onchange
// mode, and a new day alone must not count as a change.
assert.equal(buildCodesBody([]), '_No active codes._');
assert.equal(msg, `:key: *Codes Today* — Monday 10 August\n\n${buildCodesBody(JSON.parse(JSON.stringify([
  { name: 'Cleaner', code: '4321', end: '2026-08-31T17:00', locks: [{ name: 'Front Door', applied: true }, { name: 'Back Door', applied: false }] },
  { name: '', code: '1111', end: null, locks: [] },
])))}`);

console.log('slack-check OK');
