import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { Pool, type PoolClient } from 'pg';

export function secret(name: string): string {
  const path = process.env[name + '_FILE'];
  return path ? readFileSync(path, 'utf8').trim() : (process.env[name] ?? '');
}
const uri = secret('DATABASE_URL');
if (!uri) throw Error('Set DATABASE_URL or DATABASE_URL_FILE');
const ca = secret('PG_CA');
if (ca && /[?&]ssl/i.test(uri)) throw Error('Set PG_CA without URL SSL options');
export const pool = new Pool({
  connectionString: uri,
  max: Number(process.env.PG_POOL_SIZE ?? 3),
  connectionTimeoutMillis: 5000,
  statement_timeout: 15000,
  ...(ca ? { ssl: { ca, rejectUnauthorized: true } } : {}),
});
pool.on('error', (e) => console.warn('Idle PostgreSQL connection lost', e.name));

interface Context {
  client: PoolClient;
  effects: Array<() => Promise<void>>;
  pending?: boolean;
}
const transactions = new AsyncLocalStorage<Context>();
export function sql() {
  return transactions.getStore()?.client ?? pool;
}
let notify: (() => void) | undefined;
export function onEnqueue(callback: () => void) {
  notify = callback;
}
export async function enqueue(topic: string, payload: string) {
  await sql().query('INSERT INTO outbox(topic,payload) VALUES ($1,$2)', [topic, payload]);
  const tx = transactions.getStore();
  if (tx) tx.pending = true;
  else notify?.();
}
export function defer(effect: () => Promise<void>) {
  const ctx = transactions.getStore();
  if (!ctx) throw Error('Write outside transaction');
  ctx.effects.push(effect);
}

// One customer per database. Serialise domain mutations across overlapping
// Swarm tasks. Read-only requests do not take the lock. Nested domain
// transactions share the connection, including reconciliation and wake writes.
export async function atomic<T>(fn: () => Promise<T>): Promise<T> {
  if (transactions.getStore()) return fn();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(82600501)');
    const ctx: Context = { client, effects: [] };
    const value = await transactions.run(ctx, async () => {
      const result = await fn();
      for (const effect of ctx.effects) await effect();
      return result;
    });
    await client.query('COMMIT');
    if (ctx.pending) notify?.();
    return value;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function migrate() {
  await atomic(async () => {
    await sql().query(`
      CREATE TABLE IF NOT EXISTS installation (
        singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
        name text NOT NULL, initialized boolean NOT NULL DEFAULT false
      );
      CREATE TABLE IF NOT EXISTS accounts (
        uid text PRIMARY KEY, email text UNIQUE NOT NULL, password text NOT NULL,
        name text, inviter text
      );
      CREATE TABLE IF NOT EXISTS sessions (
        hash text PRIMARY KEY, uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
        authenticated timestamptz DEFAULT now(), expires timestamptz DEFAULT now()+interval '7 days'
      );
      CREATE SEQUENCE IF NOT EXISTS revisions;
      CREATE TABLE IF NOT EXISTS documents (
        path text PRIMARY KEY, parent text NOT NULL, data jsonb NOT NULL,
        revision bigint NOT NULL DEFAULT nextval('revisions')
      );
      CREATE INDEX IF NOT EXISTS collection_path ON documents(parent);
      CREATE UNIQUE INDEX IF NOT EXISTS unique_key ON documents((data->>'key')) WHERE parent LIKE '%/apiKeys';
      CREATE TABLE IF NOT EXISTS outbox (
        id bigserial PRIMARY KEY, topic text NOT NULL, payload text NOT NULL,
        due timestamptz NOT NULL DEFAULT now(), expires timestamptz DEFAULT now()+interval '5 minutes'
      );
      CREATE TABLE IF NOT EXISTS schedule (name text PRIMARY KEY, due timestamptz NOT NULL);
      CREATE TABLE IF NOT EXISTS images (name text PRIMARY KEY, bytes bytea NOT NULL);
    `);
    const name = process.env.KEYPER_TENANT;
    if (!name || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name))
      throw Error('Set KEYPER_TENANT to a stable customer slug');
    await sql().query('INSERT INTO installation(name) VALUES ($1) ON CONFLICT DO NOTHING', [name]);
    const { rows } = await sql().query('SELECT name FROM installation');
    if (rows[0].name !== name) throw Error('Database belongs to a different tenant');
  });
}
