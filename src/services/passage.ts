// ------------------------------------------------------------------
// Passage mode — named keep-unlocked windows ("Morning", "Afternoon")
// applied to a set of locks. The document lives in
// `passageSchedules/{id}`.
//
// Unlike codes/cards this does NOT go through locks/{id}.desired: passage
// mode is a lock SETTING, and the lock holds the whole window list at once
// (CONFIGURE_PASSAGE_MODE clears then re-adds). So every write here
// recomputes a lock's COMPLETE window set from all schedules targeting it
// and pushes it as one `set_passage_mode` op — last writer wins, no diff,
// nothing to drift out of sync.
// ------------------------------------------------------------------

import { collection, deleteDoc, doc, getDocs, setDoc, updateDoc, Timestamp } from 'firebase/firestore';
import { orgRef } from './firebase';
import { applyLockSetting } from './locks';
import type { PassageSchedule } from '@/data/access-control';
import { passageValue } from '@/data/access-control';

export interface PassageScheduleInput {
  name: string;
  /** TTLock weekday numbers 1 (Mon) … 7 (Sun); empty = every day. */
  days?: number[] | null;
  start: string; // "HH:MM"
  end: string;
  lockIds: string[];
}

/** Display labels for TTLock weekday numbers 1 (Mon) … 7 (Sun). */
export const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** One-line human summary: "Mon–Fri 06:00–11:00". */
export function describePassage(s: PassageSchedule): string {
  const window = `${s.start}–${s.end}`;
  if (!s.days?.length) return `Every day ${window}`;
  const days = [...s.days].sort((a, b) => a - b);
  const runs: string[] = [];
  for (let i = 0; i < days.length; ) {
    let j = i;
    while (j + 1 < days.length && days[j + 1] === days[j]! + 1) j++;
    runs.push(
      j > i ? `${DAY_LABELS[days[i]! - 1]}–${DAY_LABELS[days[j]! - 1]}` : DAY_LABELS[days[i]! - 1]!,
    );
    i = j + 1;
  }
  return `${runs.join(', ')} ${window}`;
}

/** Returns an error message, or null when the input is valid. */
export function validatePassage(input: PassageScheduleInput): string | null {
  if (!input.name.trim()) return 'Give the schedule a name.';
  if (!/^\d{2}:\d{2}$/.test(input.start) || !/^\d{2}:\d{2}$/.test(input.end))
    return 'Set a start and end time.';
  // The lock stores one daily window per entry — it can't span midnight. Split a
  // 20:00–02:00 requirement into two schedules.
  if (input.end <= input.start)
    return 'The end time must be after the start — a window can’t cross midnight.';
  if (!input.lockIds.length) return 'Pick at least one lock.';
  return null;
}

function docFields(input: PassageScheduleInput) {
  return {
    name: input.name.trim(),
    days: input.days?.length ? [...input.days].sort((a, b) => a - b) : null,
    start: input.start,
    end: input.end,
    lockIds: [...new Set(input.lockIds)],
  };
}

/** Every schedule in the org (self-contained read — this is the source of truth). */
async function allSchedules(): Promise<PassageSchedule[]> {
  const snap = await getDocs(collection(orgRef(), 'passageSchedules'));
  return snap.docs.map((d) => d.data() as PassageSchedule);
}

/**
 * Recompute and push the complete passage config for each of `lockIds`. Locks
 * with no schedules left get "0" — passage mode cleared off the lock.
 */
async function pushToLocks(lockIds: string[], by: string): Promise<void> {
  if (!lockIds.length) return;
  const schedules = await allSchedules();
  await Promise.all(
    [...new Set(lockIds)].map((lockId) =>
      applyLockSetting(
        lockId,
        'set_passage_mode',
        passageValue(schedules.filter((s) => s.lockIds.includes(lockId))),
        by,
      ),
    ),
  );
}

export async function createPassageSchedule(
  input: PassageScheduleInput,
  by: string,
): Promise<PassageSchedule> {
  const err = validatePassage(input);
  if (err) throw new Error(err);
  const ref = doc(collection(orgRef(), 'passageSchedules'));
  const schedule: PassageSchedule = { id: ref.id, ...docFields(input), createdAt: Timestamp.now() };
  await setDoc(ref, schedule);
  await pushToLocks(schedule.lockIds, by);
  return schedule;
}

/**
 * Update a schedule and re-push every lock it touches — including the ones it was
 * REMOVED from, which need the window dropped off the hardware.
 */
export async function updatePassageSchedule(
  existing: PassageSchedule,
  input: PassageScheduleInput,
  by: string,
): Promise<void> {
  const err = validatePassage(input);
  if (err) throw new Error(err);
  const fields = docFields(input);
  await updateDoc(doc(orgRef(), 'passageSchedules', existing.id), fields);
  await pushToLocks([...existing.lockIds, ...fields.lockIds], by);
}

/** Delete a schedule and clear its window off every lock that held it. */
export async function deletePassageSchedule(schedule: PassageSchedule, by: string): Promise<void> {
  await deleteDoc(doc(orgRef(), 'passageSchedules', schedule.id));
  await pushToLocks(schedule.lockIds, by);
}
