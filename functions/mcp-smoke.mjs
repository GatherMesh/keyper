// Smoke test for the MCP endpoint (src/mcp.ts). Run after `npm run build`:
//   node mcp-smoke.mjs
// Exercises the handshake, tool listing, error paths and the venue-local time
// conversion — everything that doesn't need Firestore. Auth lives in the
// express middleware (auth.ts orgContext), so the handler is called directly
// inside a fake org context; the missing-key rejection is checked separately.
import assert from 'node:assert';
const { handleMcp, handleMcpGet, venueTimestamp } = await import('./lib/mcp.js');
const { withOrg } = await import('./lib/config.js');
const { orgContext } = await import('./lib/auth.js');

const call = async (body) => {
  const out = { status: 200, body: undefined, ended: false };
  const res = {
    status(s) { out.status = s; return this; },
    json(b) { out.body = b; },
    end() { out.ended = true; },
  };
  await withOrg('smoke-org', () => handleMcp({ body }, res));
  return out;
};

// initialize echoes a known protocol version…
const init = await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
assert.equal(init.body.result.protocolVersion, '2025-03-26');
assert.equal(init.body.result.serverInfo.name, 'keyper');
assert.deepEqual(init.body.result.capabilities, { tools: {} });

// …and answers an unknown one with the server's newest.
const init2 = await call({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
assert.equal(init2.body.result.protocolVersion, '2025-06-18');

// notifications/initialized → 202, no body
const note = await call({ jsonrpc: '2.0', method: 'notifications/initialized' });
assert.equal(note.status, 202);
assert.ok(note.ended);

// tools/list → every tool, each with a description and an object schema
const list = await call({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
assert.deepEqual(list.body.result.tools.map((t) => t.name), [
  'list_locks', 'get_lock', 'unlock_lock',
  'list_access_codes', 'list_access_cards',
  'create_access_code', 'delete_access_code',
]);
assert.ok(list.body.result.tools.every((t) => t.description && t.inputSchema.type === 'object'));

// unknown method → -32601; garbage body → -32600
assert.equal((await call({ jsonrpc: '2.0', id: 4, method: 'nope' })).body.error.code, -32601);
assert.equal((await call([1, 2, 3])).body.error.code, -32600);

// bad tool args surface as an isError result, not a protocol error
const badArgs = await call({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'unlock_lock', arguments: {} } });
assert.equal(badArgs.body.result.isError, true);
assert.match(badArgs.body.result.content[0].text, /lockId/);

// no key → the org middleware refuses before any handler runs (401 HttpError).
{
  const err = await new Promise((resolve) =>
    orgContext({ path: '/mcp', method: 'POST', header: () => undefined }, {}, resolve),
  );
  assert.equal(err.status, 401);
}
// …and outside an org context the Firestore handle refuses to resolve a path.
const { db } = await import('./lib/config.js');
assert.throws(() => db.doc('locks/x'), /outside an org context/);

// GET → 405
{
  const out = { status: 200 };
  handleMcpGet({}, { status(s) { out.status = s; return this; }, json() {} });
  assert.equal(out.status, 405);
}

// venueTimestamp: Brisbane wall clock → UTC instant, regardless of process TZ
// (run me with TZ=UTC and TZ=Australia/Brisbane — same answer).
assert.equal(venueTimestamp('2026-08-01T00:00').toDate().toISOString(), '2026-07-31T14:00:00.000Z');
// V8's Date.parse reads these as real instants — the format gate must reject them.
for (const bad of ['yesterday-ish', '8/1/2026', '2026-08-01', '2026-08-01 10:00']) {
  assert.throws(() => venueTimestamp(bad), /invalid datetime/, bad);
}

console.log(`mcp smoke: all checks passed (TZ=${process.env.TZ ?? 'system'})`);
