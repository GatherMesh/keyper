// ------------------------------------------------------------------
// Standalone access codes — pins created manually on a chosen group of
// locks, independent of bookings/users (e.g. one code per month for a
// cleaning crew, applied to 5 of the 20 locks). The document lives in
// `accessCodes/{id}`; the on-lock intent is written through the same
// provisioning primitives booking credentials use, so the reconciler
// and gateways treat both identically.
// ------------------------------------------------------------------

import { collection, doc, setDoc, updateDoc, deleteDoc, Timestamp } from 'firebase/firestore';
import { orgRef } from './firebase';
import { generateCode, provisionAccessCode, revokeAccessCode } from './provisioning';
import type { AccessCode } from '@/data/access-control';

/** TTLock passcodes are 4–9 digits. Returns an error message, or null when valid. */
export function validateCodeValue(code: string): string | null {
  if (!/^\d{4,9}$/.test(code)) return 'Codes are 4–9 digits.';
  return null;
}

export interface AccessCodeInput {
  name: string;
  code: string;
  start?: string | null; // datetime-local, e.g. "2026-07-01T00:00"
  end?: string | null;
  /** Named schedule (accessHours/{id}); replaces start/end when set. Weekly-hours schedules are cards-only. */
  accessHoursId?: string | null;
  lockIds: string[];
  /** Zones the code follows; locks joining one later inherit it (see AccessCode.zoneIds). */
  zoneIds?: string[];
}

/** Create an access code and provision it onto its locks. */
export async function createAccessCode(input: AccessCodeInput): Promise<AccessCode> {
  const err = validateCodeValue(input.code);
  if (err) throw new Error(err);
  const ref = doc(collection(orgRef(), 'accessCodes'));
  const code: AccessCode = {
    id: ref.id,
    name: input.name.trim(),
    code: input.code,
    start: input.start ?? null,
    end: input.end ?? null,
    accessHoursId: input.accessHoursId ?? null,
    lockIds: [...new Set(input.lockIds)],
    zoneIds: input.zoneIds ?? [],
    rev: 0,
    createdAt: Timestamp.now(),
  };
  await setDoc(ref, code);
  await provisionAccessCode(code);
  return code;
}

/**
 * Update an access code. Lock-set changes diff into targeted grants/revokes.
 * A change to the pin value or validity window re-issues the credential under
 * a bumped rev — revoke the old rev everywhere it was, ensure the new rev on
 * the (possibly different) lock set — because the reconciler only reacts to
 * presence, never to an edited value/window on an already-active credential.
 */
export async function updateAccessCode(
  existing: AccessCode,
  input: AccessCodeInput,
): Promise<void> {
  const err = validateCodeValue(input.code);
  if (err) throw new Error(err);

  const lockIds = [...new Set(input.lockIds)];
  const reissue =
    input.code !== existing.code ||
    (input.start ?? null) !== (existing.start ?? null) ||
    (input.end ?? null) !== (existing.end ?? null) ||
    (input.accessHoursId ?? null) !== (existing.accessHoursId ?? null);

  const next: AccessCode = {
    ...existing,
    name: input.name.trim(),
    code: input.code,
    start: input.start ?? null,
    end: input.end ?? null,
    accessHoursId: input.accessHoursId ?? null,
    lockIds,
    zoneIds: input.zoneIds ?? [],
    rev: reissue ? existing.rev + 1 : existing.rev,
  };

  await updateDoc(doc(orgRef(), 'accessCodes', existing.id), {
    name: next.name,
    code: next.code,
    start: next.start,
    end: next.end,
    accessHoursId: next.accessHoursId,
    lockIds: next.lockIds,
    zoneIds: next.zoneIds ?? [],
    rev: next.rev,
  });

  if (reissue) {
    // Old rev off every lock that held it, new rev onto the new lock set.
    await revokeAccessCode(existing, existing.lockIds);
    await provisionAccessCode(next);
  } else {
    const removed = existing.lockIds.filter((id) => !lockIds.includes(id));
    const added = lockIds.filter((id) => !existing.lockIds.includes(id));
    if (removed.length) await revokeAccessCode(existing, removed);
    if (added.length) await provisionAccessCode(next, added);
  }
}

/**
 * Re-issue an access code under a bumped rev without changing its own fields —
 * used when the accessHours schedule it references was edited (the reconciler
 * only reacts to credential presence, so a schedule change must revoke the old
 * rev and ensure the new one to reach the lock).
 */
export async function reissueAccessCode(code: AccessCode): Promise<void> {
  const next: AccessCode = { ...code, rev: code.rev + 1 };
  await updateDoc(doc(orgRef(), 'accessCodes', code.id), { rev: next.rev });
  await revokeAccessCode(code, code.lockIds);
  await provisionAccessCode(next);
}

/** Revoke an access code from all its locks and delete the document. */
export async function deleteAccessCode(code: AccessCode): Promise<void> {
  await revokeAccessCode(code, code.lockIds);
  await deleteDoc(doc(orgRef(), 'accessCodes', code.id));
}

// ── Monthly batches ────────────────────────────────────────────────
// "One code per calendar month" — the common venue pattern (July, August, …
// codes handed out ahead of time). Each month becomes its own AccessCode doc
// valid from the 1st 00:00 up to the 1st 00:00 of the following month.

/** Default digits in an auto-generated batch code. */
export const BATCH_CODE_LENGTH = 6;

/** Months in a batch are capped to keep the create dialog honest. */
export const BATCH_MAX_MONTHS = 24;

/** Inputs for one code per calendar month across [fromMonth, toMonth] ("YYYY-MM"). */
export function monthlyCodeInputs(
  fromMonth: string,
  toMonth: string,
  lockIds: string[],
  zoneIds: string[] = [],
  codeLength = BATCH_CODE_LENGTH,
  namePrefix = '',
): AccessCodeInput[] {
  if (!Number.isInteger(codeLength) || codeLength < 4 || codeLength > 9)
    throw new Error('Code length must be 4–9 digits.');
  const parse = (m: string) => {
    const match = /^(\d{4})-(\d{2})$/.exec(m);
    if (!match) return null;
    return { y: Number(match[1]), m: Number(match[2]) };
  };
  const from = parse(fromMonth);
  const to = parse(toMonth);
  if (!from || !to) throw new Error('Pick a start and end month.');

  const months = (to.y - from.y) * 12 + (to.m - from.m) + 1;
  if (months < 1) throw new Error('The end month is before the start month.');
  if (months > BATCH_MAX_MONTHS)
    throw new Error(`Batches are capped at ${BATCH_MAX_MONTHS} months.`);

  const pad = (n: number) => String(n).padStart(2, '0');
  const out: AccessCodeInput[] = [];
  for (let i = 0; i < months; i++) {
    const y = from.y + Math.floor((from.m - 1 + i) / 12);
    const m = ((from.m - 1 + i) % 12) + 1;
    const nextY = m === 12 ? y + 1 : y;
    const nextM = m === 12 ? 1 : m + 1;
    out.push({
      name:
        (namePrefix.trim() ? `${namePrefix.trim()} - ` : '') +
        new Date(y, m - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
      code: generateCode(codeLength),
      start: `${y}-${pad(m)}-01T00:00`,
      end: `${nextY}-${pad(nextM)}-01T00:00`,
      lockIds,
      zoneIds,
    });
  }
  return out;
}
