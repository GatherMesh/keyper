// Self-check for the account-deletion scope rule. Run after `npm run build`:
//   node account-check.mjs
import assert from 'node:assert/strict';
import { isLastOwner } from './lib/account.js';

const owner = { id: 'a', role: 'Owner', superadmin: true };
const op = { id: 'b', role: 'Operator' };
const owner2 = { id: 'c', role: 'Owner' };

assert.equal(isLastOwner('a', 'a', [owner]), true); // sole admin
assert.equal(isLastOwner('a', 'a', [owner, op]), true); // staff don't keep an org alive
assert.equal(isLastOwner('a', 'a', [owner, owner2]), false); // co-owner keeps it
assert.equal(isLastOwner('b', 'a', [owner, op]), false); // staff never take the org down
assert.equal(isLastOwner('c', 'a', [owner2]), true); // founder already gone
assert.equal(isLastOwner('a', 'a', []), true); // profile missing, org doc still names them
assert.equal(isLastOwner('a', 'a', [owner, { id: 'p', role: 'Owner', platformAdmin: true }]), true); // platform admin doesn't count
console.log('account-check ok');
