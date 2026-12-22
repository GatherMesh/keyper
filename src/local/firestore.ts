import { request } from './http';

export class Timestamp {
  constructor(readonly seconds: number, readonly nanoseconds: number) {}
  static fromMillis(ms: number) {
    const seconds = Math.floor(ms / 1000);
    return new Timestamp(seconds, Math.round((ms - seconds * 1000) * 1e6));
  }
  static fromDate(date: Date) { return Timestamp.fromMillis(date.getTime()); }
  static now() { return Timestamp.fromMillis(Date.now()); }
  toMillis() { return this.seconds * 1000 + this.nanoseconds / 1e6; }
  toDate() { return new Date(this.toMillis()); }
  toJSON() { return { $timestamp: this.toMillis(), seconds: this.seconds, nanoseconds: this.nanoseconds }; }
}

type Data = Record<string, unknown>;
type Constraint = { field: string; operator: string; value?: unknown } | { order: string; direction: string } | { limit: number };
type Reference = { path: string; id: string; kind: 'document' | 'collection'; constraints?: Constraint[] };
export type DocumentReference<T = Data> = Reference & { _data?: T };
export function initializeFirestore() { return { path: '' }; }
export function connectFirestoreEmulator() { /* same-origin Rust API */ }
export function persistentLocalCache() { return {}; }
export function persistentMultipleTabManager() { return {}; }
export function terminate() { return Promise.resolve(); }

function ref(kind: Reference['kind'], parent: { path: string }, path: string[]) {
  const full = [parent.path, ...path].filter(Boolean).join('/');
  return { kind, path: full, id: full.split('/').at(-1) ?? '' };
}
export function collection(parent: { path: string }, ...path: string[]) { return ref('collection', parent, path); }
export function doc(parent: { path: string }, ...path: string[]) {
  return ref('document', parent, path.length ? path : [crypto.randomUUID()]);
}
export function where(field: string, operator: string, value: unknown): Constraint { return { field, operator, value }; }
export function orderBy(order: string, direction = 'asc'): Constraint { return { order, direction }; }
export function limit(count: number): Constraint { return { limit: count }; }
export function query(base: Reference, ...constraints: Constraint[]): Reference { return { ...base, constraints }; }
export const serverTimestamp = () => ({ $transform: 'timestamp' });
export const deleteField = () => ({ $transform: 'delete' });
export const increment = (value: number) => ({ $transform: 'increment', value });
export const arrayUnion = (...values: unknown[]) => ({ $transform: 'union', values });
export const arrayRemove = (...values: unknown[]) => ({ $transform: 'remove', values });

function hydrate(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(hydrate);
  if (value && typeof value === 'object') {
    if ('$timestamp' in value && typeof value.$timestamp === 'number') return Timestamp.fromMillis(value.$timestamp);
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, hydrate(child)]));
  }
  return value;
}
interface Row { path: string; data: Data }
class DocumentSnapshot {
  readonly ref: Reference;
  readonly id: string;
  private readonly value: Data | undefined;
  constructor(path: string, data?: Data) {
    this.ref = ref('document', { path }, []);
    this.id = this.ref.id;
    this.value = hydrate(data) as Data | undefined;
  }
  exists() { return this.value !== undefined; }
  data() { return this.value; }
  get(key: string) {
    return key.split('.').reduce<unknown>((value, part) => value && typeof value === 'object' ? (value as Data)[part] : undefined, this.value);
  }
}
class QuerySnapshot {
  readonly docs: DocumentSnapshot[];
  constructor(rows: Row[]) { this.docs = rows.map((row) => new DocumentSnapshot(row.path, row.data)); }
  get empty() { return !this.docs.length; }
  get size() { return this.docs.length; }
  forEach(callback: (row: DocumentSnapshot) => void) { this.docs.forEach(callback); }
}
function snapshot(reference: Reference, rows: Row[]) {
  return reference.kind === 'document' ? new DocumentSnapshot(reference.path, rows[0]?.data) : new QuerySnapshot(rows);
}
interface ReadResult { rows?: Row[]; error?: string }
async function read(reference: Reference) {
  const [result] = await request<ReadResult[]>('read', { reads: [reference] });
  if (!result || result.error) throw new Error(result?.error ?? 'Missing response');
  return snapshot(reference, result.rows ?? []);
}
export const getDoc = (reference: Reference) => read(reference) as Promise<DocumentSnapshot>;
export const getDocs = (reference: Reference) => read(reference) as Promise<QuerySnapshot>;
export const getDocsFromServer = getDocs;

type Subscription = { ref: Reference; callback: (snap: never) => void; error?: (error: Error) => void; last?: string };
const subscriptions = new Set<Subscription>();
let timer: ReturnType<typeof setTimeout> | undefined;
let running = false;
function schedule(delay = 0) {
  if (timer) clearTimeout(timer);
  if (!running && subscriptions.size) timer = setTimeout(() => void refresh(), delay);
}
async function refresh() {
  if (running) return;
  running = true;
  const active = [...subscriptions];
  try {
    const results = await request<ReadResult[]>('read', { reads: active.map((sub) => sub.ref) });
    active.forEach((sub, index) => {
      if (!subscriptions.has(sub)) return;
      const result = results[index];
      if (result?.error) { sub.error?.(new Error(result.error)); return; }
      const serialized = JSON.stringify(result?.rows ?? []);
      if (serialized !== sub.last) {
        sub.last = serialized;
        sub.callback(snapshot(sub.ref, result?.rows ?? []) as never);
      }
    });
  } catch (error) {
    console.error('Keyper subscription refresh failed', error);
  } finally {
    running = false;
    schedule(1200);
  }
}
export function onSnapshot(reference: Reference, callback: (snap: never) => void, error?: (error: Error) => void) {
  const sub: Subscription = { ref: reference, callback, ...(error ? { error } : {}) };
  subscriptions.add(sub);
  schedule();
  return () => { subscriptions.delete(sub); };
}

type Write = { path: string; action: 'set' | 'update' | 'delete'; data?: Data; merge?: boolean };
async function commit(writes: Write[]) { await request('write', { writes }); schedule(); }
export const setDoc = (document: Reference, data: Data, options?: { merge?: boolean }) => commit([{ path: document.path, action: 'set', data, ...(options ?? {}) }]);
export const updateDoc = (document: Reference, data: Data) => commit([{ path: document.path, action: 'update', data }]);
export const deleteDoc = (document: Reference) => commit([{ path: document.path, action: 'delete' }]);
export async function addDoc(parent: Reference, data: Data) { const document = doc(parent); await setDoc(document, data); return document; }
export function writeBatch() {
  const writes: Write[] = [];
  return {
    set(document: Reference, data: Data, options?: { merge?: boolean }) { writes.push({ path: document.path, action: 'set', data, ...(options ?? {}) }); },
    update(document: Reference, data: Data) { writes.push({ path: document.path, action: 'update', data }); },
    delete(document: Reference) { writes.push({ path: document.path, action: 'delete' }); },
    commit: () => commit(writes),
  };
}
