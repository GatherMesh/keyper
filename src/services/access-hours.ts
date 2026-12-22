// ------------------------------------------------------------------
// Access Hours — named, reusable schedules ("Business Hours", "Permanent")
// that standalone codes/cards follow (and, later, people's access
// credentials). The document lives in `accessHours/{id}`; credentials
// reference one by `accessHoursId`, and provisioning resolves it at
// grant time (see services/provisioning.ts scheduleFor). Editing a
// schedule re-issues every credential that uses it, because the
// reconciler only reacts to credential presence, never to an edited
// window on an already-active credential.
// ------------------------------------------------------------------

import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
  Timestamp,
} from 'firebase/firestore';
import { orgRef } from './firebase';
import { reissueAccessCode } from './access-codes';
import { reissueAccessCard } from './access-cards';
import type { AccessCard, AccessCode, AccessHours } from '@/data/access-control';
import { accessHoursCategory } from '@/data/access-control';

export interface AccessHoursInput {
  name: string;
  /** TTLock weekday numbers 1 (Mon) … 7 (Sun); empty = every day, all day. */
  days?: number[] | null;
  dayStart?: string | null; // "HH:MM"
  dayEnd?: string | null;
  start?: string | null; // datetime-local activation bounds
  end?: string | null;
}

/** Display labels for TTLock weekday numbers 1 (Mon) … 7 (Sun). */
export const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** One-line human summary: "Mon–Fri 09:00–17:00 · until 31 Dec 2026". */
export function describeAccessHours(h: AccessHours): string {
  const parts: string[] = [];
  if (h.days?.length) {
    const days = [...h.days].sort((a, b) => a - b);
    const runs: string[] = [];
    for (let i = 0; i < days.length; ) {
      let j = i;
      while (j + 1 < days.length && days[j + 1] === days[j]! + 1) j++;
      runs.push(
        j > i
          ? `${DAY_LABELS[days[i]! - 1]}–${DAY_LABELS[days[j]! - 1]}`
          : DAY_LABELS[days[i]! - 1]!,
      );
      i = j + 1;
    }
    parts.push(`${runs.join(', ')} ${h.dayStart ?? '00:00'}–${h.dayEnd ?? '23:59'}`);
  } else {
    parts.push('All day, every day');
  }
  const fmt = (s: string) =>
    new Date(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  if (h.start) parts.push(`from ${fmt(h.start)}`);
  if (h.end) parts.push(`until ${fmt(h.end)}`);
  return parts.join(' · ');
}

/** Human label for the TTLock category a schedule maps onto. */
export function categoryLabel(h: Pick<AccessHours, 'days' | 'start' | 'end'>): string {
  const c = accessHoursCategory(h);
  return c === 'cyclic' ? 'Weekly (cyclic)' : c === 'period' ? 'Dated (period)' : 'Permanent';
}

/** Returns an error message, or null when the input is valid. */
export function validateAccessHours(input: AccessHoursInput): string | null {
  if (!input.name.trim()) return 'Give the schedule a name.';
  if (input.days?.length) {
    if (!input.dayStart || !input.dayEnd) return 'Weekly hours need a daily start and end time.';
    if (input.dayEnd <= input.dayStart) return 'The daily end time must be after the start.';
  }
  if (input.start && input.end && new Date(input.end) <= new Date(input.start))
    return 'The active-until date must be after the active-from date.';
  return null;
}

function docFields(input: AccessHoursInput) {
  return {
    name: input.name.trim(),
    days: input.days?.length ? [...input.days].sort((a, b) => a - b) : null,
    dayStart: input.days?.length ? (input.dayStart ?? null) : null,
    dayEnd: input.days?.length ? (input.dayEnd ?? null) : null,
    start: input.start ?? null,
    end: input.end ?? null,
  };
}

export async function createAccessHours(input: AccessHoursInput): Promise<AccessHours> {
  const err = validateAccessHours(input);
  if (err) throw new Error(err);
  const ref = doc(collection(orgRef(), 'accessHours'));
  const hours: AccessHours = { id: ref.id, ...docFields(input), createdAt: Timestamp.now() };
  await setDoc(ref, hours);
  return hours;
}

/** The codes/cards currently following a schedule (self-contained Firestore reads). */
async function referencing(hoursId: string): Promise<{ codes: AccessCode[]; cards: AccessCard[] }> {
  const [codeSnap, cardSnap] = await Promise.all([
    getDocs(query(collection(orgRef(), 'accessCodes'), where('accessHoursId', '==', hoursId))),
    getDocs(query(collection(orgRef(), 'accessCards'), where('accessHoursId', '==', hoursId))),
  ]);
  return {
    codes: codeSnap.docs.map((d) => d.data() as AccessCode),
    cards: cardSnap.docs.map((d) => d.data() as AccessCard),
  };
}

/**
 * Update a schedule and re-issue every code/card that follows it, so the change
 * actually reaches the locks. Weekly hours can only be enforced on cards (see
 * CredCycle), so adding them to a schedule that codes follow is refused.
 */
export async function updateAccessHours(existing: AccessHours, input: AccessHoursInput): Promise<void> {
  const err = validateAccessHours(input);
  if (err) throw new Error(err);
  const { codes, cards } = await referencing(existing.id);
  if (input.days?.length && codes.length)
    throw new Error(
      `${codes.length} access code${codes.length === 1 ? '' : 's'} follow${codes.length === 1 ? 's' : ''} this schedule — TTLock can't enforce weekly hours on pin codes, so remove them from it first.`,
    );
  await updateDoc(doc(orgRef(), 'accessHours', existing.id), docFields(input));
  for (const c of codes) await reissueAccessCode(c);
  for (const c of cards) await reissueAccessCard(c);
}

/** Delete a schedule. Refused while anything still follows it. */
export async function deleteAccessHours(hours: AccessHours): Promise<void> {
  const { codes, cards } = await referencing(hours.id);
  const n = codes.length + cards.length;
  if (n)
    throw new Error(
      `${n} credential${n === 1 ? '' : 's'} still follow${n === 1 ? 's' : ''} this schedule — move them off it first.`,
    );
  await deleteDoc(doc(orgRef(), 'accessHours', hours.id));
}
