// ------------------------------------------------------------------
// Standalone access cards — RFID cards granted directly on a chosen
// group of locks, independent of bookings/users. The card twin of
// services/access-codes.ts: the `accessCards/{id}` doc is the source of
// truth, and the on-lock intent flows through the same provisioning
// primitives (and so the same reconciler + gateways) as everything else.
// ------------------------------------------------------------------

import {
  collection,
  doc,
  getDocsFromServer,
  setDoc,
  updateDoc,
  deleteDoc,
  Timestamp,
} from 'firebase/firestore';
import { orgRef } from './firebase';
import { provisionAccessCard, revokeAccessCard } from './provisioning';
import type { AccessCard, Lock } from '@/data/access-control';
import { withTimeout } from '@/utils/with-timeout';

// ── UID handling ───────────────────────────────────────────────────
// A MIFARE Classic 1K UID is 4 bytes. Readers hand it out either as hex
// ("04:A3:9F:2C", "04A39F2C", "0x04a39f2c") or as its decimal integer —
// accept both and store the integer, which is what the lock credential
// model wants (see DesiredCredential ic_card).

const UID_MAX = 0xffffffff;

/** Parse a card UID in hex or decimal form. Returns null when unusable. */
export function parseCardUid(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n >= 1 && n <= UID_MAX ? n : null;
  }
  const hex = s.replace(/^0x/i, '').replace(/[^0-9a-fA-F]/g, '');
  if (!hex || hex.length > 8 || !/^[0-9a-fA-F:\s.-]+$/.test(s.replace(/^0x/i, ''))) return null;
  const n = parseInt(hex, 16);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

/**
 * Canonical display form of a UID: 4 hex bytes, "04:A3:9F:2C".
 *
 * TOTAL on purpose. This runs in a render path, so throwing here doesn't produce a
 * broken row — it blanks the whole page. `uid` is typed as a number, but the value
 * arrives from a Firestore document that `bind()` blind-casts, so one doc written by
 * an older schema (or by hand) is enough to take the Cards page down entirely.
 */
export function uidToHex(uid: number | null | undefined): string {
  if (typeof uid !== 'number' || !Number.isFinite(uid)) return '—';
  return uid.toString(16).toUpperCase().padStart(8, '0').match(/.{2}/g)!.join(':');
}

export interface AccessCardInput {
  name: string;
  tag?: string;
  uid: number;
  start?: string | null; // datetime-local, e.g. "2026-07-01T00:00"
  end?: string | null;
  /** Named schedule (accessHours/{id}); replaces start/end when set. */
  accessHoursId?: string | null;
  lockIds: string[];
  /** Zones the card follows; locks joining one later inherit it (see AccessCode.zoneIds). */
  zoneIds?: string[];
}

/** Create an access card and provision it onto its locks. */
export async function createAccessCard(input: AccessCardInput, id?: string): Promise<AccessCard> {
  const ref = id ? doc(orgRef(), 'accessCards', id) : doc(collection(orgRef(), 'accessCards'));
  const card: AccessCard = {
    id: ref.id,
    tag: input.tag?.trim() ?? '',
    name: input.name.trim() || uidToHex(input.uid),
    uid: input.uid,
    start: input.start ?? null,
    end: input.end ?? null,
    accessHoursId: input.accessHoursId ?? null,
    lockIds: [...new Set(input.lockIds)],
    zoneIds: input.zoneIds ?? [],
    rev: 0,
    createdAt: Timestamp.now(),
  };
  await withTimeout(setDoc(ref, card));
  await provisionAccessCard(card);
  return card;
}

/** Resume an identical CSV safely, including cards saved before provisioning failed. */
export async function importAccessCards(
  inputs: AccessCardInput[],
  progress: (message: string) => void,
): Promise<void> {
  if (!inputs.length) return;
  progress('Checking saved cards…');
  const snapshot = await withTimeout(getDocsFromServer(collection(orgRef(), 'accessCards')));
  const saved = snapshot.docs.map((d) => ({ ...d.data(), id: d.id }) as AccessCard);
  // Validate the entire plan before writing anything. Never change an existing grant on retry.
  const plan = inputs.map((input) => {
    const matches = saved.filter((c) => c.uid === input.uid);
    const existing = matches[0];
    const sorted = (ids: string[]) => [...new Set(ids)].sort().join('\n');
    if (
      matches.length > 1 ||
      (existing &&
        (existing.name !== input.name.trim() ||
          (existing.start ?? null) !== (input.start ?? null) ||
          (existing.end ?? null) !== (input.end ?? null) ||
          (existing.accessHoursId ?? null) !== (input.accessHoursId ?? null) ||
          sorted(existing.lockIds ?? []) !== sorted(input.lockIds) ||
          (existing.zoneIds ?? []).length))
    )
      throw new Error(
        `Card “${input.name}” already exists with different details. Use the original import window or edit it separately.`,
      );
    return { input, existing };
  });
  // Resume a partially saved batch under its original tag, even after reopening the dialog.
  const tags = [...new Set(plan.flatMap(({ existing }) => (existing?.tag ? [existing.tag] : [])))];
  const tag = tags.length === 1 ? tags[0] : undefined;
  for (const [i, { input, existing }] of plan.entries()) {
    progress(`${i} of ${plan.length} ready · ${existing ? 'Checking' : 'Saving'} ${input.name}…`);
    if (existing) await provisionAccessCard(existing);
    // Stable IDs also make retry safe if an earlier write completes after a timeout.
    else await createAccessCard({ ...input, tag: tag ?? input.tag ?? '' }, `csv-${input.uid}`);
    progress(`${i + 1} of ${plan.length} ready`);
  }
}

/**
 * Update an access card. Same semantics as updateAccessCode: lock-set changes
 * diff into targeted grants/revokes; a UID or window change re-issues the
 * credential under a bumped rev (revoke old everywhere, ensure new), because
 * the reconciler only reacts to presence.
 */
export async function updateAccessCard(
  existing: AccessCard,
  input: AccessCardInput,
): Promise<void> {
  const lockIds = [...new Set(input.lockIds)];
  const reissue =
    input.uid !== existing.uid ||
    (input.start ?? null) !== (existing.start ?? null) ||
    (input.end ?? null) !== (existing.end ?? null) ||
    (input.accessHoursId ?? null) !== (existing.accessHoursId ?? null);

  const next: AccessCard = {
    ...existing,
    tag: input.tag?.trim() ?? existing.tag ?? '',
    name: input.name.trim() || uidToHex(input.uid),
    uid: input.uid,
    start: input.start ?? null,
    end: input.end ?? null,
    accessHoursId: input.accessHoursId ?? null,
    lockIds,
    zoneIds: input.zoneIds ?? [],
    rev: reissue ? existing.rev + 1 : existing.rev,
  };

  await updateDoc(doc(orgRef(), 'accessCards', existing.id), {
    tag: next.tag,
    name: next.name,
    uid: next.uid,
    start: next.start,
    end: next.end,
    accessHoursId: next.accessHoursId,
    lockIds: next.lockIds,
    zoneIds: next.zoneIds ?? [],
    rev: next.rev,
  });

  if (reissue) {
    await revokeAccessCard(existing, existing.lockIds);
    await provisionAccessCard(next);
  } else {
    const removed = existing.lockIds.filter((id) => !lockIds.includes(id));
    const added = lockIds.filter((id) => !existing.lockIds.includes(id));
    if (removed.length) await revokeAccessCard(existing, removed);
    if (added.length) await provisionAccessCard(next, added);
  }
}

/**
 * Re-issue an access card under a bumped rev without changing its own fields —
 * the card twin of reissueAccessCode (used when its accessHours schedule was edited).
 */
export async function reissueAccessCard(card: AccessCard): Promise<void> {
  const next: AccessCard = { ...card, rev: card.rev + 1 };
  await updateDoc(doc(orgRef(), 'accessCards', card.id), { rev: next.rev });
  await revokeAccessCard(card, card.lockIds);
  await provisionAccessCard(next);
}

/** Revoke an access card from all its locks and delete the document. */
export async function deleteAccessCard(card: AccessCard): Promise<void> {
  await revokeAccessCard(card, card.lockIds);
  await deleteDoc(doc(orgRef(), 'accessCards', card.id));
}

// ── Bulk parsing ───────────────────────────────────────────────────
// The bulk-add textarea takes one card per line: the UID (hex or decimal),
// optionally followed by a label. e.g.
//   04:A3:9F:2C  Cleaner 1
//   2882382632   Cleaner 2

export interface BulkParseResult {
  cards: Array<{ uid: number; name: string }>;
  /** 1-based line numbers that didn't parse (blank lines are skipped, not errors). */
  badLines: number[];
}

export function parseBulkCards(text: string): BulkParseResult {
  const cards: Array<{ uid: number; name: string }> = [];
  const badLines: number[] = [];
  const seen = new Set<number>();
  text.split('\n').forEach((line, i) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    // The UID is the first whitespace/comma-delimited token; the rest is the label.
    const m = /^([^,\s]+)[,\s]*(.*)$/.exec(trimmed)!;
    const uid = parseCardUid(m[1]!);
    if (uid == null) {
      badLines.push(i + 1);
      return;
    }
    if (seen.has(uid)) return; // duplicate within the batch — keep the first
    seen.add(uid);
    cards.push({ uid, name: m[2]!.trim() || uidToHex(uid) });
  });
  return { cards, badLines };
}

/** Validate the entire CSV before granting any access. Lock names must match exactly. */
export function parseCardCsv(
  text: string,
  locks: Pick<Lock, 'id' | 'name' | 'adopted' | 'static'>[],
): AccessCardInput[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let closed = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let i = 0; i <= source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === undefined) throw new Error('CSV has an unclosed quoted field.');
      if (c === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else field += c;
    } else if (c === ',' || c === '\n' || c === '\r' || c === undefined) {
      row.push(field.trim());
      field = '';
      closed = false;
      if (c !== ',') {
        if (row.some(Boolean)) rows.push(row);
        row = [];
        if (c === '\r' && source[i + 1] === '\n') i++;
      }
    } else if (c === '"' && !field && !closed) {
      quoted = true;
    } else {
      if (closed || c === '"') throw new Error('CSV has an unexpected character beside a quote.');
      field += c;
    }
  }

  const headers = rows.shift()?.map((h) => h.toLowerCase());
  const nameCol = headers?.indexOf('card name') ?? -1;
  const uidCol = headers?.indexOf('card uid') ?? -1;
  const locksCol =
    headers?.findIndex((h) => h === 'locks' || h === 'locks (semi-colon separated)') ?? -1;
  if (!headers || headers.length !== 3 || Math.min(nameCol, uidCol, locksCol) < 0) {
    throw new Error('Expected CSV headers: Card Name, Card UID, Locks (Semi-Colon Separated).');
  }
  const seen = new Set<number>();
  return rows.flatMap((cells, index) => {
    const fail = (message: string): never => {
      throw new Error(`CSV record ${index + 2}: ${message}`);
    };
    if (cells.length !== 3) fail('Expected three columns.');
    if (!cells[nameCol] || !cells[uidCol] || !cells[locksCol]) return [];
    const name = cells[nameCol];
    const uid = parseCardUid(cells[uidCol]);
    if (uid == null) return fail('Invalid Card UID; use 4 hex bytes or a decimal number.');
    if (seen.has(uid)) fail('Duplicate Card UID in this CSV. Combine its locks into one row.');
    seen.add(uid);
    const names = cells[locksCol].split(';').map((n) => n.trim());
    if (names.some((n) => !n))
      fail('Specify lock names separated by semicolons, without empty entries.');
    const lockIds = names.map((lockName) => {
      const matches = locks.filter((l) => l.name.trim() === lockName);
      if (matches.length !== 1)
        return fail(`Lock “${lockName}” is ${matches.length ? 'ambiguous' : 'unknown'}.`);
      const lock = matches[0]!;
      if (lock.adopted === false || lock.static) fail(`Lock “${lockName}” cannot accept cards.`);
      return lock.id;
    });
    return [{ name, uid, lockIds: [...new Set(lockIds)] }];
  });
}
