// Bench-only HTTPS target. No persistent state, lock commands or firmware.
// Type "return" on stdin to send the test gateway back to its Firebase profile.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { createInterface } from 'node:readline';

const { TLS_CERT, TLS_KEY, GATEWAY_ID, TEST_GATEWAY_KEY, PORT = '8443' } = process.env;
if (!TLS_CERT || !TLS_KEY || !GATEWAY_ID || !TEST_GATEWAY_KEY)
  throw new Error('Set TLS_CERT, TLS_KEY, GATEWAY_ID and TEST_GATEWAY_KEY');

let returning = false;
const server = createServer(
  {
    cert: readFileSync(TLS_CERT),
    key: readFileSync(TLS_KEY),
  },
  async (req, res) => {
    const reply = (status, payload) => {
      const data = JSON.stringify(payload);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      });
      res.end(data);
    };
    if (
      req.headers.authorization !== 'Bearer ' + TEST_GATEWAY_KEY ||
      req.headers['x-gateway-id'] !== GATEWAY_ID
    )
      return reply(401, {});
    const route = req.method + ' ' + req.url.split('?')[0];
    if (route === 'GET /api/gateway-config')
      return reply(200, { serverProfiles: 1, pollIntervalMs: 15000 });
    if (route === 'GET /api/wifi') return reply(200, { networks: [] });
    if (route === 'GET /api/firmware') return reply(200, { update: false });
    if (route === 'POST /api/gateway-logs') {
      req.resume();
      return reply(200, {});
    }
    if (route !== 'POST /api/jobs') return reply(404, {});
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) return reply(413, {});
      }
      const poll = JSON.parse(body);
      if (poll.profileProbe === true) {
        console.log('Profile probe received');
        return reply(200, { gatewayId: GATEWAY_ID, profileProbe: true, jobs: [] });
      }
      if (poll.gateway?.serverProfile !== 'standalone') return reply(400, {});
      console.log('Standalone heartbeat received', returning ? '(return requested)' : '');
      reply(200, {
        gatewayId: GATEWAY_ID,
        jobs: [],
        gatewayOps: returning ? ['switch_firebase'] : [],
      });
      returning = false;
    } catch {
      reply(400, {});
    }
  },
);
server.listen(Number(PORT), process.env.HOST ?? '127.0.0.1', () => {
  console.log(
    'Test server listening on port',
    server.address().port,
    'under /api. Type return to switch back.',
  );
});
createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === 'return') returning = true;
});
