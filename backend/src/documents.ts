// The subset of the document API used by the existing lock/job handlers.
// Query values and JSON paths are always parameters, never SQL fragments.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { atomic, defer, sql } from './database.js';

export type DocumentData = Record<string, any>;
export class Timestamp {
  constructor(
    readonly seconds: number,
    readonly nanoseconds: number,
  ) {}
  static now() {
    return this.fromMillis(Date.now());
  }
  static fromMillis(ms: number) {
    const s = Math.floor(ms / 1000);
    return new Timestamp(s, Math.round((ms - s * 1000) * 1e6));
  }
  toMillis() {
    return this.seconds * 1000 + this.nanoseconds / 1e6;
  }
  toDate() {
    return new Date(this.toMillis());
  }
  isEqual(other?: Timestamp) {
    return other?.seconds === this.seconds && other.nanoseconds === this.nanoseconds;
  }
  toJSON() {
    return {
      $timestamp: this.toMillis(),
      seconds: this.seconds,
      nanoseconds: this.nanoseconds,
      _seconds: this.seconds,
      _nanoseconds: this.nanoseconds,
    };
  }
}
export const FieldValue = {
  serverTimestamp: () => ({ $transform: 'timestamp' }),
  delete: () => ({ $transform: 'delete' }),
  increment: (value: number) => ({ $transform: 'increment', value }),
  arrayUnion: (...values: unknown[]) => ({ $transform: 'union', values }),
  arrayRemove: (...values: unknown[]) => ({ $transform: 'remove', values }),
};
export type FieldValue = ReturnType<(typeof FieldValue)[keyof typeof FieldValue]>;
function map(v: any): v is DocumentData {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Timestamp);
}
function safe(key: string) {
  if (!key || ['__proto__', 'constructor', 'prototype'].includes(key)) throw Error('Invalid field');
  return key;
}
function revive(v: any): any {
  if (Array.isArray(v)) return v.map(revive);
  if (!map(v)) return v;
  if (typeof v.$timestamp === 'number') return Timestamp.fromMillis(v.$timestamp);
  return Object.fromEntries(Object.entries(v).map(([k, v]) => [safe(k), revive(v)]));
}
function resolve(v: any, old: any, merge: boolean): any {
  if (Array.isArray(v)) return v.map((item) => resolve(item, undefined, false));
  if (!map(v)) return v;
  if (v.$timestamp !== undefined) return revive(v);
  switch (v.$transform) {
    case 'timestamp':
      return Timestamp.now();
    case 'delete':
      return undefined;
    case 'increment':
      return (typeof old === 'number' ? old : 0) + Number(v.value);
    case 'union':
    case 'remove': {
      let items = Array.isArray(old) ? [...old] : [];
      for (const item of revive(v.values)) {
        const same = (a: unknown) => isDeepStrictEqual(a, item);
        if (v.$transform === 'remove') items = items.filter((a) => !same(a));
        else if (!items.some(same)) items.push(item);
      }
      return items;
    }
  }
  const data: DocumentData = merge && map(old) && Object.keys(v).length ? { ...old } : {};
  for (const [k, item] of Object.entries(v)) {
    if (item === undefined) continue;
    const value = resolve(item, old?.[safe(k)], merge);
    if (value === undefined) delete data[k];
    else data[k] = value;
  }
  return data;
}
function patch(old: DocumentData, fields: DocumentData) {
  const data = { ...old };
  for (const [key, item] of Object.entries(fields)) {
    if (item === undefined) continue;
    const parts = key.split('.').map(safe);
    const leaf = parts.pop()!;
    let target = data;
    for (const part of parts) target = target[part] = map(target[part]) ? { ...target[part] } : {};
    const value = resolve(item, target[leaf], false);
    if (value === undefined) delete target[leaf];
    else target[leaf] = value;
  }
  return data;
}
function validate(path: string, doc: boolean) {
  const parts = path.split('/');
  if (
    path.length > 1200 ||
    parts.length % 2 !== (doc ? 0 : 1) ||
    parts.some((p) => !p || p.length > 200 || p === '.' || p === '..' || /[\x00-\x1f]/.test(p))
  )
    throw Error('Invalid path');
}
export class DocumentSnapshot {
  constructor(
    readonly ref: DocumentReference,
    private value?: DocumentData,
    readonly updateTime?: string,
  ) {}
  get id() {
    return this.ref.id;
  }
  get exists() {
    return this.value !== undefined;
  }
  get(key: string): any {
    return key.split('.').reduce<any>((v, k) => v?.[safe(k)], this.value);
  }
  data() {
    return this.value;
  }
}
export interface QueryDocumentSnapshot extends DocumentSnapshot {
  data(): DocumentData;
}
type Change = (before: DocumentSnapshot, after: DocumentSnapshot) => Promise<void>;
export const changes: Change[] = [];
type Options = { merge?: boolean; lastUpdateTime?: string };
export class DocumentReference {
  constructor(readonly path: string) {
    validate(path, true);
  }
  get id() {
    return this.path.split('/').at(-1)!;
  }
  get parent(): Collection {
    return new Collection(this.path.slice(0, this.path.lastIndexOf('/')));
  }
  collection(name: string) {
    return new Collection(this.path + '/' + name);
  }
  async get() {
    const { rows } = await sql().query('SELECT data,revision FROM documents WHERE path=$1', [
      this.path,
    ]);
    return new DocumentSnapshot(this, revive(rows[0]?.data), rows[0]?.revision);
  }
  set(data: DocumentData, opts?: Options) {
    return this.write('set', data, opts);
  }
  update(data: DocumentData, opts?: Options) {
    return this.write('update', data, opts);
  }
  delete(opts?: Options) {
    return this.write('delete', {}, opts);
  }
  async write(action: 'set' | 'update' | 'delete', fields: DocumentData, opts: Options = {}) {
    await atomic(async () => {
      const before = await this.get(),
        old = before.data();
      if (opts.lastUpdateTime !== undefined && before.updateTime !== opts.lastUpdateTime)
        throw Error('Stale revision');
      if (!old && action === 'update') throw Error('Missing document');
      const data =
        action === 'delete'
          ? undefined
          : action === 'update'
            ? patch(old!, fields)
            : resolve(fields, old, !!opts.merge);
      if (isDeepStrictEqual(old, data)) return;
      if (data === undefined) await sql().query('DELETE FROM documents WHERE path=$1', [this.path]);
      else {
        if (!map(data)) throw Error('Expected document');
        await sql().query(
          `INSERT INTO documents(path,parent,data) VALUES ($1,$2,$3)
          ON CONFLICT(path) DO UPDATE SET data=excluded.data,revision=excluded.revision`,
          [this.path, this.parent.path, data],
        );
      }
      const after = new DocumentSnapshot(this, data);
      for (const handler of changes) defer(() => handler(before, after));
    });
  }
}
export type Constraint =
  | { field: string; operator: string; value: unknown }
  | { order: string; direction?: string }
  | { limit: number };
export class Collection {
  constructor(
    readonly path: string,
    readonly constraints: Constraint[] = [],
    private group = false,
  ) {
    validate(path, false);
  }
  get parent(): DocumentReference | null {
    return this.path.includes('/')
      ? new DocumentReference(this.path.slice(0, this.path.lastIndexOf('/')))
      : null;
  }
  doc(id: string = randomUUID()) {
    return new DocumentReference(this.path + '/' + id);
  }
  async add(data: DocumentData) {
    const doc = this.doc();
    await doc.set(data);
    return doc;
  }
  select() {
    return this;
  }
  private with(c: Constraint) {
    return new Collection(this.path, [...this.constraints, c], this.group);
  }
  where(field: string, operator: string, value: unknown) {
    return this.with({ field, operator, value });
  }
  orderBy(order: string, direction = 'asc') {
    return this.with({ order, direction });
  }
  limit(limit: number) {
    return this.with({ limit });
  }
  async get() {
    const args: unknown[] = [this.path],
      bind = (v: unknown) => '$' + args.push(v);
    const filters = [this.group ? "split_part(parent,'/',-1)=$1" : 'parent=$1'];
    const order: string[] = [];
    let limit = '';
    for (const c of this.constraints) {
      if ('field' in c) {
        const op = new Map([
          ['==', '='],
          ['<', '<'],
          ['>', '>'],
          ['<=', '<='],
          ['>=', '>='],
          ['array-contains', '@>'],
        ]).get(c.operator);
        if (!op) throw Error('Unsupported comparison');
        const value = revive(c.value);
        filters.push(
          '(data #> ' +
            bind(c.field.split('.')) +
            '::text[]) ' +
            op +
            ' ' +
            bind(JSON.stringify(op === '@>' ? [value] : value)) +
            '::jsonb',
        );
      } else if ('order' in c) {
        const field = '(data #> ' + bind(c.order.split('.')) + '::text[])';
        filters.push(field + ' IS NOT NULL');
        order.push(field + (c.direction === 'desc' ? ' DESC' : ' ASC'));
      } else if (Number.isSafeInteger(c.limit) && c.limit >= 0) limit = ' LIMIT ' + bind(c.limit);
      else throw Error('Unsupported constraint');
    }
    const result = await sql().query(
      'SELECT path,data,revision FROM documents WHERE ' +
        filters.join(' AND ') +
        ' ORDER BY ' +
        [...order, 'path'].join(',') +
        limit,
      args,
    );
    const docs = result.rows.map(
      (row) =>
        new DocumentSnapshot(
          new DocumentReference(row.path),
          revive(row.data),
          row.revision,
        ) as QueryDocumentSnapshot,
    );
    return {
      docs,
      size: docs.length,
      empty: !docs.length,
      forEach: (fn: (s: QueryDocumentSnapshot) => void) => docs.forEach(fn),
    };
  }
}
type Mask = { fieldMask: string[] };
async function getAll(...refs: (DocumentReference | Mask)[]) {
  const docs = refs.filter((x): x is DocumentReference => x instanceof DocumentReference);
  if (!docs.length) return [];
  const { rows } = await sql().query(
    'SELECT path,data,revision FROM documents WHERE path=ANY($1::text[])',
    [docs.map((d) => d.path)],
  );
  const byPath = new Map(rows.map((row) => [row.path, row]));
  return docs.map((ref) => {
    const row = byPath.get(ref.path);
    return new DocumentSnapshot(ref, revive(row?.data), row?.revision);
  });
}
export class Transaction {
  private writes: Array<() => Promise<void>> = [];
  getAll = getAll;
  get<T extends DocumentReference | Collection>(ref: T) {
    return ref.get() as ReturnType<T['get']>;
  }
  set(ref: DocumentReference, data: DocumentData, opts?: Options) {
    this.writes.push(() => ref.set(data, opts));
    return this;
  }
  update(ref: DocumentReference, data: DocumentData) {
    this.writes.push(() => ref.update(data));
    return this;
  }
  delete(ref: DocumentReference, opts?: Options) {
    this.writes.push(() => ref.delete(opts));
    return this;
  }
  async commit() {
    await atomic(async () => {
      for (const write of this.writes) await write();
    });
  }
  close() {
    return this.commit();
  }
}
const store = {
  settings(_opts: { ignoreUndefinedProperties: true }) {},
  doc: (path: string) => new DocumentReference(path),
  collection: (path: string) => new Collection(path),
  collectionGroup: (name: string) => new Collection(name, [], true),
  batch: () => new Transaction(),
  bulkWriter: () => new Transaction(),
  getAll,
  async runTransaction<T>(fn: (tx: Transaction) => Promise<T>) {
    return atomic(async () => {
      const tx = new Transaction();
      const v = await fn(tx);
      await tx.commit();
      return v;
    });
  },
  async recursiveDelete(ref: DocumentReference) {
    await atomic(async () => {
      await sql().query('DELETE FROM documents WHERE starts_with(path,$1)', [ref.path + '/']);
      await ref.delete();
    });
  },
};
export function getFirestore() {
  return store;
}
