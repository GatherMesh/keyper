import express, { type ErrorRequestHandler } from 'express';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import * as handlers from '../../functions/src/index.js';
import { CONFIG, root } from '../../functions/src/config.js';
import { bootstrap, admin } from './admin.js';
import { atomic, migrate, onEnqueue, pool, secret, sql } from './database.js';
import { HttpsError } from './runtime.js';
import { Timestamp } from './documents.js';
import { dispatch, startPublisher, stopPublisher } from './messaging.js';

// Requests can land on any task during a rollout. Always check revocation.
Object.assign(CONFIG, { AUTH_CACHE_TTL: 0 });
const app = express();
app.disable('x-powered-by');
app.get('/ready', (_req, res) => {
  pool.query('SELECT 1').then(
    () => res.sendStatus(200),
    () => res.sendStatus(503),
  );
});
app.use(['/admin', '/api'], (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use('/admin', express.json({ limit: '8mb' }), admin);
app.use(
  '/api',
  (req, res, next) => {
    const gateway = req.header('x-gateway-id');
    if (gateway && !/^[A-Za-z0-9_-]{1,100}$/.test(gateway)) return res.sendStatus(400);
    next();
  },
  handlers.api,
);
app.use(express.static(process.env.WEB_ROOT ?? 'public'));
app.use(((error, _req, res, _next) => {
  if (error instanceof HttpsError) {
    const status: Record<string, number> = {
      'permission-denied': 403,
      unauthenticated: 401,
      'not-found': 404,
      'failed-precondition': 409,
    };
    res.status(status[error.code] ?? 400).json({ error: error.message });
    return;
  }
  if (error.status === 400 || error.status === 413) {
    res.status(error.status).json({ error: 'Invalid request' });
    return;
  }
  console.error('Request failed', error.name, error.code);
  res.status(500).json({ error: 'Operation failed' });
}) as ErrorRequestHandler);

async function schedule() {
  for (const [name, job] of Object.entries(handlers)) {
    if (!job || typeof job !== 'object' || !('minutes' in job)) continue;
    // One claimant per aligned time window even across task replacements.
    const result = await pool.query(
      `INSERT INTO schedule(name,due) VALUES($1,
      date_bin($2::interval,now(),timestamptz '2000-01-01 UTC')+$2::interval)
      ON CONFLICT(name) DO UPDATE SET due=excluded.due WHERE schedule.due<=now() RETURNING name`,
      [name, job.minutes + ' minutes'],
    );
    if (result.rowCount) await job.run();
  }
}
async function publishFirmware([board, version, image, factory]: string[]) {
  if (![board, version].every((s) => s && /^[\w.-]{1,100}$/.test(s)) || !image)
    throw Error('publish-firmware BOARD VERSION IMAGE [FACTORY]');
  const data = readFileSync(image);
  const name = board + '__' + version;
  await atomic(async () => {
    await sql().query('INSERT INTO images VALUES ($1,$2)', [name, data]);
    if (factory)
      await sql().query('INSERT INTO images VALUES ($1,$2)', [
        name + '.factory',
        readFileSync(factory),
      ]);
    await root
      .doc('firmware/' + name)
      .set({
        board,
        version,
        object: name,
        factoryObject: factory ? name + '.factory' : undefined,
        md5: createHash('md5').update(data).digest('hex'),
        size: data.length,
        createdAt: Timestamp.now(),
      });
  });
}
async function main() {
  for (let attempt = 0; ; attempt++) {
    try {
      await migrate();
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (
        attempt >= 8 ||
        !['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', '57P03', 'ECONNRESET'].includes(code)
      )
        throw error;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  if (process.argv[2] === 'publish-firmware') {
    await publishFirmware(process.argv.slice(3));
    await pool.end();
    return;
  }
  await bootstrap();
  startPublisher();
  const port = Number(process.env.PORT ?? 8080);
  const server = app.listen(port, '0.0.0.0', () =>
    console.log('Keyper ready', process.env.KEYPER_TENANT, port),
  );
  const tls = secret('TLS_CERT')
    ? createServer({ key: secret('TLS_KEY'), cert: secret('TLS_CERT') }, app).listen(8443)
    : undefined;
  let stopping = false;
  function repeat(task: () => Promise<void>, ms: number) {
    const run = async () => {
      if (stopping) return;
      try {
        await task();
      } catch (e) {
        console.error(task.name, 'failed', (e as Error).name);
      }
      if (!stopping) setTimeout(run, ms).unref();
    };
    void run();
  }
  // Deliver promptly on commit. Periodic sweeps recover work from lost tasks
  // without polling an idle managed database twice a second per replica.
  let busy = false,
    pending = false;
  async function drain() {
    if (stopping) return;
    if (busy) {
      pending = true;
      return;
    }
    busy = true;
    try {
      do {
        pending = false;
        if (await dispatch()) pending = true;
      } while (pending && !stopping);
    } catch (e) {
      console.warn('Outbox sweep failed', (e as Error).name);
    } finally {
      busy = false;
    }
  }
  onEnqueue(() => void drain());
  repeat(drain, 10000);
  repeat(schedule, 30000);
  function stop() {
    stopping = true;
    setTimeout(() => process.exit(1), 25000).unref();
    tls?.close();
    server.close(async () => {
      stopPublisher();
      await pool.end();
    });
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
main().catch((e) => {
  console.error('Keyper startup failed', e.code ?? e.message);
  process.exit(1);
});
