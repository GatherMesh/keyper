// ------------------------------------------------------------------
// Credential provisioning — the only place the admin app writes
// `locks/{id}.desired`. Every event that could change what a lock
// should grant (a user added/removed, a card or pin changed, a booking
// window edited, a zone's locks changed, an admin created, a standalone
// access code created/edited) funnels through here.
//
// We never write ops directly. Writing a lock's `desired` credentials
// (and bumping `desired.generation`) is what drives the backend: the
// `reconcileOnLockWrite` Cloud Function diffs desired vs. actual and
// materialises the ops onto `lockState/{id}`. So "create ops for the
// locks" means, in this layer: write the affected principals' desired
// credentials onto every lock in their zones — present:true to grant,
// present:false to revoke — and let the reconciler do the rest.
// ------------------------------------------------------------------

import {
  arrayRemove,
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  writeBatch,
  deleteField,
  increment,
  Timestamp,
} from 'firebase/firestore';
import { db, orgRef } from './firebase';
import { withTimeout } from '@/utils/with-timeout';
import type {
  AccessCard,
  AccessCode,
  AccessHours,
  Booking,
  CredCycle,
  DesiredCredential,
  Fingerprint,
  User,
  Zone,
} from '@/data/access-control';
import { accessHoursCycle } from '@/data/access-control';

// ── Credential id scheme ──────────────────────────────────────────
// Stable per-principal ids so a later grant/revoke targets the same
// credential the reconciler already knows about (it keys ops by credId).
const pinCredId = (userId: string) => `u${userId}:pin`;
const cardCredId = (userId: string) => `u${userId}:card`;
const adminPinCredId = (adminId: string) => `admin${adminId}:pin`;
// Standalone access codes/cards embed the doc's revision: the reconciler only
// diffs credential *presence*, so changing a value or window must re-issue it
// under a fresh credId (revoke the old rev, ensure the new) to reach the lock.
// Exported so the UI can look up a code/card's per-lock state (desired / actual /
// ops are all keyed by this id — see ProvisioningSummary).
export const accessCodeCredId = (codeId: string, rev: number) => `code${codeId}:r${rev}:pin`;
export const accessCardCredId = (cardId: string, rev: number) => `card${cardId}:r${rev}:ic`;
export const fingerprintCredId = (fpId: string, rev: number) => `fp${fpId}:r${rev}:fr`;

type Window = { validFrom: Timestamp | null; validTo: Timestamp | null };
const PERMANENT: Window = { validFrom: null, validTo: null };

// ── Value helpers ─────────────────────────────────────────────────

/** A random numeric passcode (default 4 digits), matching the seed dataset. */
export function generateCode(len = 4): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += String(b % 10);
  return out;
}

/**
 * Coerce a stored card value to the integer the lock credential model wants.
 * New cards are saved as integers (see EditCardDialog); seeded rows carry a
 * hex string like "04:A3:9F:2C". Returns null for "no usable card".
 */
export function cardToNumber(card: unknown): number | null {
  if (typeof card === 'number') return Number.isFinite(card) ? card : null;
  if (typeof card !== 'string') return null;
  const s = card.trim();
  if (!s || s === '—') return null;
  if (/^\d+$/.test(s)) return Number(s);
  const hex = s.replace(/[^0-9a-fA-F]/g, '');
  if (!hex) return null;
  const n = parseInt(hex, 16);
  return Number.isFinite(n) ? n : null;
}

/** A guest's window is its booking's bounds; everyone else is permanent. */
function windowFor(user: User, booking: Booking | undefined): Window {
  if (user.type !== 'guest') return PERMANENT;
  if (booking?.start && booking?.end) {
    return {
      validFrom: Timestamp.fromDate(new Date(booking.start)),
      validTo: Timestamp.fromDate(new Date(booking.end)),
    };
  }
  return PERMANENT;
}

// ── Firestore reads (kept self-contained so any caller, even one that
//    only holds a userId, can provision without the reactive store) ──

async function loadZones(): Promise<Zone[]> {
  const snap = await getDocs(collection(orgRef(), 'zones'));
  return snap.docs.map((d) => d.data() as Zone);
}

async function loadUser(userId: string): Promise<User | undefined> {
  const snap = await getDoc(doc(orgRef(), 'users', userId));
  return snap.exists() ? (snap.data() as User) : undefined;
}

async function loadBooking(bookingId: string): Promise<Booking | undefined> {
  const snap = await getDoc(doc(orgRef(), 'bookings', bookingId));
  return snap.exists() ? (snap.data() as Booking) : undefined;
}

async function allLockIds(): Promise<string[]> {
  const snap = await getDocs(collection(orgRef(), 'locks'));
  return snap.docs.map((d) => d.id);
}

/** Union of lock ids across the given zones (by id). */
function lockIdsForZoneIds(zones: Zone[], zoneIds: string[]): string[] {
  const want = new Set(zoneIds);
  const set = new Set<string>();
  for (const z of zones) if (want.has(z.id)) z.lockIds.forEach((id) => set.add(id));
  return [...set];
}

/** Union of lock ids across the given zones (by name — bookings store names). */
function lockIdsForZoneNames(zones: Zone[], names: string[]): string[] {
  const want = new Set(names);
  const set = new Set<string>();
  for (const z of zones) if (want.has(z.name)) z.lockIds.forEach((id) => set.add(id));
  return [...set];
}

/**
 * The locks a user should hold credentials on. Prefers the zones stored on the
 * user (set at creation); falls back to the booking's zones for guests and to
 * the whole building for host/staff — matching the access shown on the user and
 * zone detail pages.
 */
async function resolveUserLocks(user: User, zones: Zone[], override?: string[]): Promise<string[]> {
  if (override?.length) return lockIdsForZoneIds(zones, override);
  if (user.zoneIds?.length) return lockIdsForZoneIds(zones, user.zoneIds);
  if (user.type === 'guest') {
    const booking = user.bId ? await loadBooking(user.bId) : undefined;
    return lockIdsForZoneNames(zones, booking?.zones ?? []);
  }
  return zones.flatMap((z) => z.lockIds).filter((id, i, a) => a.indexOf(id) === i);
}

// ── The one write primitive ───────────────────────────────────────

type CredEntry = { credId: string; cred: DesiredCredential };

/**
 * Merge the given credential entries into each lock's `desired` and bump its
 * `generation`, which is what fires the reconciler. One `set(...,{merge:true})`
 * per lock (Firestore forbids writing a doc twice in a batch and deep-merges
 * the nested map, so other principals' credentials on the lock are preserved),
 * chunked to stay under the 500-writes-per-batch limit.
 */
async function applyToLocks(lockIds: string[], entries: CredEntry[]): Promise<void> {
  if (!lockIds.length || !entries.length) return;
  const credentials: Record<string, DesiredCredential> = {};
  for (const e of entries) credentials[e.credId] = e.cred;
  // Revocations only (present:false) — see the unadopted-lock rule below.
  const revocations: Record<string, DesiredCredential> = {};
  for (const e of entries) if (!e.cred.present) revocations[e.credId] = e.cred;

  // Only write to locks that actually exist. A merge-`set` creates the doc when
  // it's absent, so provisioning a user/zone whose `lockIds` point at a lock
  // with no physical device (e.g. the demo zones' l2/l6/l8/l9) would conjure a
  // phantom lock. Real lock docs come from the adopt flow as gateways report
  // sightings — never from provisioning.
  //
  // A discovered-but-unadopted lock (adopted === false) additionally never
  // receives GRANTS: it holds no admin credentials and the reconciler refuses
  // to materialise ops for it (see functions reconcileLock 'not-adopted'), so
  // granted intent would sit dormant and then activate unannounced whenever
  // the lock is adopted. Revocations still go through — they overwrite any
  // dormant grant written before this rule existed, so deleting a code/card
  // genuinely clears it everywhere. Every provisioning path funnels through
  // here, so the rule holds regardless of what the caller selected.
  //
  // A static lock (coded padlock — see locks.ts createStaticLock) takes no intent
  // at all, grants or revocations: there is no device to push to, and the code is
  // already recorded on the accessCodes doc for broadcast.
  const lockSnap = await withTimeout(getDocs(collection(orgRef(), 'locks')));
  const adoptedById = new Map(
    lockSnap.docs
      .filter((d) => d.data().static !== true)
      .map((d) => [d.id, d.data().adopted !== false]),
  );
  const targets = [...new Set(lockIds)]
    .filter((id) => adoptedById.has(id))
    .map((id) => ({ id, creds: adoptedById.get(id) ? credentials : revocations }))
    .filter((t) => Object.keys(t.creds).length > 0);
  if (!targets.length) return;

  const CHUNK = 450;
  for (let i = 0; i < targets.length; i += CHUNK) {
    const batch = writeBatch(db);
    for (const t of targets.slice(i, i + CHUNK)) {
      batch.set(
        doc(orgRef(), 'locks', t.id),
        { desired: { generation: increment(1), credentials: t.creds } },
        { merge: true },
      );
    }
    await withTimeout(batch.commit());
  }
}

// Credential builders (full objects — every field set, so the merge writes
// exactly the intended credential rather than leaving stale keys behind).
function pinCred(value: string, present: boolean, w: Window): DesiredCredential {
  return { type: 'passcode', value, present, validFrom: w.validFrom, validTo: w.validTo };
}
function cardCred(
  value: number,
  present: boolean,
  w: Window,
  cycle: CredCycle | null = null,
): DesiredCredential {
  return { type: 'ic_card', value, present, validFrom: w.validFrom, validTo: w.validTo, cycle };
}

// ── User-facing operations ────────────────────────────────────────

/**
 * Grant (or refresh) a user's credentials on every lock in their zones: a
 * passcode from `user.code`, and an RFID card when one is assigned. Call after
 * creating a user, editing their window, or changing their zones. `zoneIds`
 * scopes the write (the add-user dialog passes the admin's selection).
 */
export async function provisionUser(userId: string, zoneIds?: string[]): Promise<void> {
  const user = await loadUser(userId);
  if (!user) return;
  const zones = await loadZones();
  const lockIds = await resolveUserLocks(user, zones, zoneIds);
  if (!lockIds.length) return;

  const booking = user.bId ? await loadBooking(user.bId) : undefined;
  const w = windowFor(user, booking);

  const entries: CredEntry[] = [];
  if (user.code) entries.push({ credId: pinCredId(userId), cred: pinCred(user.code, true, w) });
  const card = user.cardOk ? cardToNumber(user.card) : null;
  if (card != null) entries.push({ credId: cardCredId(userId), cred: cardCred(card, true, w) });

  await applyToLocks(lockIds, entries);
}

/**
 * Revoke every credential a user holds (set present:false so the reconciler
 * emits the removes). Call before deleting a user or to cut all their access.
 */
export async function revokeUser(userId: string): Promise<void> {
  const user = await loadUser(userId);
  if (!user) return;
  const zones = await loadZones();
  const lockIds = await resolveUserLocks(user, zones);
  if (!lockIds.length) return;

  await applyToLocks(lockIds, [
    { credId: pinCredId(userId), cred: pinCred(user.code || '0', false, PERMANENT) },
    { credId: cardCredId(userId), cred: cardCred(cardToNumber(user.card) ?? 0, false, PERMANENT) },
  ]);
}

/** Push a user's RFID card onto their locks (after assigning/changing it). */
export async function provisionUserCard(userId: string): Promise<void> {
  const user = await loadUser(userId);
  if (!user) return;
  const card = cardToNumber(user.card);
  if (card == null) return;
  const zones = await loadZones();
  const lockIds = await resolveUserLocks(user, zones);
  if (!lockIds.length) return;
  const booking = user.bId ? await loadBooking(user.bId) : undefined;
  await applyToLocks(lockIds, [
    { credId: cardCredId(userId), cred: cardCred(card, true, windowFor(user, booking)) },
  ]);
}

/** Revoke a user's RFID card from their locks (after clearing it). */
export async function revokeUserCard(userId: string): Promise<void> {
  const user = await loadUser(userId);
  if (!user) return;
  const zones = await loadZones();
  const lockIds = await resolveUserLocks(user, zones);
  if (!lockIds.length) return;
  await applyToLocks(lockIds, [
    { credId: cardCredId(userId), cred: cardCred(cardToNumber(user.card) ?? 0, false, PERMANENT) },
  ]);
}

/** Push a user's passcode onto their locks (after resetting their code). */
export async function provisionUserPin(userId: string): Promise<void> {
  const user = await loadUser(userId);
  if (!user?.code) return;
  const zones = await loadZones();
  const lockIds = await resolveUserLocks(user, zones);
  if (!lockIds.length) return;
  const booking = user.bId ? await loadBooking(user.bId) : undefined;
  await applyToLocks(lockIds, [
    { credId: pinCredId(userId), cred: pinCred(user.code, true, windowFor(user, booking)) },
  ]);
}

// ── Booking-level operations ──────────────────────────────────────

/** Users attached to a booking. */
async function usersForBooking(bookingId: string): Promise<User[]> {
  const snap = await getDocs(collection(orgRef(), 'users'));
  return snap.docs.map((d) => d.data() as User).filter((u) => u.bId === bookingId);
}

/**
 * Re-provision every user on a booking. Covers "the booking's access window
 * changed" (new validity on existing credentials) and "zones were added to the
 * booking" (credentials written onto the newly-reachable locks).
 */
export async function reprovisionBooking(bookingId: string): Promise<void> {
  const users = await usersForBooking(bookingId);
  for (const u of users) await provisionUser(u.id);
}

// ── Zone-membership operations ────────────────────────────────────

/** Guests whose booking includes the zone, plus all host/staff (building-wide). */
async function usersWithZone(zoneName: string): Promise<User[]> {
  const [usersSnap, bookingsSnap] = await Promise.all([
    getDocs(collection(orgRef(), 'users')),
    getDocs(collection(orgRef(), 'bookings')),
  ]);
  const users = usersSnap.docs.map((d) => d.data() as User);
  const bookings = bookingsSnap.docs.map((d) => d.data() as Booking);
  const bookingHasZone = new Map(bookings.map((b) => [b.id, b.zones.includes(zoneName)]));
  return users.filter((u) =>
    u.type === 'guest' ? (u.bId ? bookingHasZone.get(u.bId) === true : false) : true,
  );
}

/**
 * Standalone codes and cards that follow a zone (`zoneIds` includes it), so a
 * lock joining or leaving the zone inherits or loses them. Their `lockIds` is
 * kept as the record of where the credential actually is — the edit dialog and
 * the per-lock provisioning summary both read it — so callers union/remove the
 * lock there as well as writing the desired credential.
 */
/** A code/card whose own validity window has already closed. */
const expired = (x: { end?: string | null }) => !!x.end && new Date(x.end) <= new Date();

// ponytail: re-reads both collections per lock (addLocksToZone loops); pass the
// loaded lists in if a zone ever takes on hundreds of codes.
async function credentialsFollowingZone(
  zoneId: string,
): Promise<{ codes: AccessCode[]; cards: AccessCard[] }> {
  const [codeSnap, cardSnap] = await Promise.all([
    getDocs(collection(orgRef(), 'accessCodes')),
    getDocs(collection(orgRef(), 'accessCards')),
  ]);
  const follows = (x: { zoneIds?: string[] }) => x.zoneIds?.includes(zoneId) === true;
  return {
    codes: codeSnap.docs.map((d) => d.data() as AccessCode).filter(follows),
    cards: cardSnap.docs.map((d) => d.data() as AccessCard).filter(follows),
  };
}

/**
 * A lock was added to a zone: grant the lock's new credentials to every user
 * whose access includes that zone, plus every standalone code/card that follows
 * the zone.
 */
export async function provisionLockForZone(zoneId: string, lockId: string): Promise<void> {
  const zone = (await loadZones()).find((z) => z.id === zoneId);
  if (!zone) return;

  // Inherit the zone's live credentials only: a monthly batch's spent months
  // would otherwise burn slots on the new lock (200 per lock). Only the doc's
  // own end is checked — a code on a named schedule is left to that schedule.
  const { codes, cards } = await credentialsFollowingZone(zoneId);
  for (const code of codes.filter((c) => !expired(c))) {
    await updateDoc(doc(orgRef(), 'accessCodes', code.id), { lockIds: arrayUnion(lockId) });
    await provisionAccessCode(code, [lockId]);
  }
  for (const card of cards.filter((c) => !expired(c))) {
    await updateDoc(doc(orgRef(), 'accessCards', card.id), { lockIds: arrayUnion(lockId) });
    await provisionAccessCard(card, [lockId]);
  }

  const users = await usersWithZone(zone.name);
  for (const u of users) {
    const booking = u.bId ? await loadBooking(u.bId) : undefined;
    const w = windowFor(u, booking);
    const entries: CredEntry[] = [];
    if (u.code) entries.push({ credId: pinCredId(u.id), cred: pinCred(u.code, true, w) });
    const card = u.cardOk ? cardToNumber(u.card) : null;
    if (card != null) entries.push({ credId: cardCredId(u.id), cred: cardCred(card, true, w) });
    await applyToLocks([lockId], entries);
  }
}

/**
 * A lock was removed from a zone: revoke the credentials of every user, code and
 * card that reached it through that zone — unless they still reach it via
 * another of their zones. A code that also names the lock by hand loses it too:
 * the doc records zones, not why each lock is in the list (same rule as users).
 */
export async function revokeLockForZone(zoneId: string, lockId: string): Promise<void> {
  const zones = await loadZones();
  const zone = zones.find((z) => z.id === zoneId);
  if (!zone) return;
  // `zones` is read before the removal commits in some callers, so treat this
  // lock as already gone from the zone when checking for other access.
  const stillReachable = (ids: string[]) =>
    zones.some((z) => z.id !== zoneId && ids.includes(z.id) && z.lockIds.includes(lockId));

  const { codes, cards } = await credentialsFollowingZone(zoneId);
  for (const code of codes) {
    if (stillReachable(code.zoneIds ?? [])) continue;
    await revokeAccessCode(code, [lockId]);
    await updateDoc(doc(orgRef(), 'accessCodes', code.id), { lockIds: arrayRemove(lockId) });
  }
  for (const card of cards) {
    if (stillReachable(card.zoneIds ?? [])) continue;
    await revokeAccessCard(card, [lockId]);
    await updateDoc(doc(orgRef(), 'accessCards', card.id), { lockIds: arrayRemove(lockId) });
  }

  const users = await usersWithZone(zone.name);
  for (const u of users) {
    const userZoneIds = u.zoneIds ?? zones.filter((z) => z.lockIds.length).map((z) => z.id);
    if (stillReachable(userZoneIds)) continue;
    await applyToLocks(
      [lockId],
      [
        { credId: pinCredId(u.id), cred: pinCred(u.code || '0', false, PERMANENT) },
        { credId: cardCredId(u.id), cred: cardCred(cardToNumber(u.card) ?? 0, false, PERMANENT) },
      ],
    );
  }
}

// ── Standalone access-code operations ─────────────────────────────
// Manually-created codes applied to an arbitrary set of locks (see
// services/access-codes.ts for the document lifecycle around these).

/** An access code's validity window, from its datetime-local bounds. */
function accessCodeWindow(code: Pick<AccessCode, 'start' | 'end'>): Window {
  return {
    validFrom: code.start ? Timestamp.fromDate(new Date(code.start)) : null,
    validTo: code.end ? Timestamp.fromDate(new Date(code.end)) : null,
  };
}

/**
 * Resolve a code/card's effective schedule: the linked accessHours doc when one
 * is set (its bounds REPLACE the credential's own start/end), else the
 * credential's own bounds. The weekly cycle only ever reaches card credentials —
 * pins can't carry one (see CredCycle) and pinCred doesn't accept it.
 */
async function scheduleFor(
  x: Pick<AccessCode, 'start' | 'end'> & { accessHoursId?: string | null },
): Promise<{ w: Window; cycle: CredCycle | null }> {
  if (x.accessHoursId) {
    const snap = await withTimeout(getDoc(doc(orgRef(), 'accessHours', x.accessHoursId)));
    if (snap.exists()) {
      const h = snap.data() as AccessHours;
      return { w: accessCodeWindow(h), cycle: accessHoursCycle(h) };
    }
  }
  return { w: accessCodeWindow(x), cycle: null };
}

/**
 * Grant an access code (at its current rev) on the given locks — defaults to
 * every lock the code is assigned to.
 */
export async function provisionAccessCode(
  code: AccessCode,
  lockIds: string[] = code.lockIds,
): Promise<void> {
  const { w } = await scheduleFor(code);
  await applyToLocks(lockIds, [
    {
      credId: accessCodeCredId(code.id, code.rev),
      cred: pinCred(code.code, true, w),
    },
  ]);
}

/**
 * Revoke an access code from the given locks. Pass the code doc as it was when
 * that rev was provisioned (its `rev` and `code` value target the right
 * on-lock credential — removals delete by value).
 */
export async function revokeAccessCode(code: AccessCode, lockIds: string[]): Promise<void> {
  await applyToLocks(lockIds, [
    { credId: accessCodeCredId(code.id, code.rev), cred: pinCred(code.code, false, PERMANENT) },
  ]);
}

/**
 * Grant an access card (at its current rev) on the given locks — defaults to
 * every lock the card is assigned to.
 */
export async function provisionAccessCard(
  card: AccessCard,
  lockIds: string[] = card.lockIds,
): Promise<void> {
  const { w, cycle } = await scheduleFor(card);
  await applyToLocks(lockIds, [
    {
      credId: accessCardCredId(card.id, card.rev),
      cred: cardCred(card.uid, true, w, cycle),
    },
  ]);
}

/** Revoke an access card from the given locks (rev/uid as provisioned — see above). */
export async function revokeAccessCard(card: AccessCard, lockIds: string[]): Promise<void> {
  await applyToLocks(lockIds, [
    { credId: accessCardCredId(card.id, card.rev), cred: cardCred(card.uid, false, PERMANENT) },
  ]);
}

// ── Fingerprint operations ────────────────────────────────────────
// A fingerprint is enrolled AT its lock (the template can't be written remotely),
// so the desired grant records what already physically happened: the reconciler
// settles `actual` directly instead of emitting an ensure op (no gateway could
// run one — see reconcile.ts Diff.enrol). Revocation is a real remove (delete
// by number).

function fpCred(value: string, present: boolean, w: Window): DesiredCredential {
  return { type: 'fingerprint', value, present, validFrom: w.validFrom, validTo: w.validTo };
}

/** Grant an enrolled fingerprint on its lock (window from its datetime-local bounds). */
export async function provisionFingerprint(fp: Fingerprint): Promise<void> {
  await applyToLocks(
    [fp.lockId],
    [
      {
        credId: fingerprintCredId(fp.id, fp.rev),
        cred: fpCred(fp.value, true, accessCodeWindow(fp)),
      },
    ],
  );
}

/** Revoke a fingerprint from its lock (queues remove_fingerprint by number). */
export async function revokeFingerprint(fp: Fingerprint): Promise<void> {
  await applyToLocks(
    [fp.lockId],
    [{ credId: fingerprintCredId(fp.id, fp.rev), cred: fpCred(fp.value, false, PERMANENT) }],
  );
}

// ── Dev stress-test operations ────────────────────────────────────
// Bulk random credentials for capacity-testing a single lock (see
// LockStressTestDialog). They are ordinary desired credentials under a
// recognisable credId prefix, so the reconciler/gateways treat them like any
// other grant. Because the reconciler is a pure re-diff of desired vs actual,
// cleanup is just deleting the desired entries: queued ensures that never ran
// coalesce to nothing, and anything already written to the lock is removed via
// the reconciler's orphan path (an op mid-session finishes first, then the
// post-report reconcile removes it too).

export const STRESS_CRED_PREFIX = 'stress-';
export const isStressCredId = (credId: string): boolean => credId.startsWith(STRESS_CRED_PREFIX);

/** Digits in a stress-test code — batch-sized entropy, like monthly codes. */
const STRESS_CODE_LENGTH = 6;

/**
 * Queue `count` random test credentials onto one lock. The credId embeds the
 * value, so values are unique within a run and a re-run that collides on a
 * value lands on the identical credential (a no-op, not a conflict).
 */
export async function provisionStressCredentials(
  lockId: string,
  kind: 'passcode' | 'ic_card',
  count: number,
): Promise<void> {
  const entries: CredEntry[] = [];
  const seen = new Set<string | number>();
  while (seen.size < count) {
    if (kind === 'passcode') {
      const code = generateCode(STRESS_CODE_LENGTH);
      if (seen.has(code)) continue;
      seen.add(code);
      entries.push({
        credId: `${STRESS_CRED_PREFIX}${code}:pin`,
        cred: pinCred(code, true, PERMANENT),
      });
    } else {
      // Random 4-byte UID, matching what a MIFARE Classic 1K presents.
      const uid = crypto.getRandomValues(new Uint32Array(1))[0]!;
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      entries.push({
        credId: `${STRESS_CRED_PREFIX}${uid}:ic`,
        cred: cardCred(uid, true, PERMANENT),
      });
    }
  }
  await applyToLocks([lockId], entries);
}

/**
 * Delete every stress-test credential from a lock's intent. Returns how many
 * were already on the lock (a remove op is queued for each) vs still only
 * queued (their pending ensure ops are dropped by the re-diff, unrun).
 */
export async function clearStressCredentials(
  lockId: string,
): Promise<{ onLock: number; queued: number }> {
  const [lockSnap, stateSnap] = await Promise.all([
    getDoc(doc(orgRef(), 'locks', lockId)),
    getDoc(doc(orgRef(), 'lockState', lockId)),
  ]);
  const desired = (lockSnap.data()?.desired?.credentials ?? {}) as Record<string, unknown>;
  const actual = (stateSnap.data()?.actual?.credentials ?? {}) as Record<
    string,
    { status?: string }
  >;
  const ids = Object.keys(desired).filter(isStressCredId);
  if (!ids.length) return { onLock: 0, queued: 0 };

  await setDoc(
    doc(orgRef(), 'locks', lockId),
    {
      desired: {
        generation: increment(1),
        credentials: Object.fromEntries(ids.map((id) => [id, deleteField()])),
      },
    },
    { merge: true },
  );

  const onLock = ids.filter((id) => actual[id]?.status === 'active').length;
  return { onLock, queued: ids.length - onLock };
}

// ── Admin operations ──────────────────────────────────────────────

/**
 * Provision an admin's master passcode onto every lock (permanent). Called when
 * an administrator account is created — fleet-wide master access.
 */
export async function provisionAdmin(adminId: string, code: string): Promise<void> {
  const lockIds = await allLockIds();
  await applyToLocks(lockIds, [
    { credId: adminPinCredId(adminId), cred: pinCred(code, true, PERMANENT) },
  ]);
}

/** Revoke an admin's master passcode from every lock. */
export async function revokeAdmin(adminId: string, code: string): Promise<void> {
  const lockIds = await allLockIds();
  await applyToLocks(lockIds, [
    { credId: adminPinCredId(adminId), cred: pinCred(code, false, PERMANENT) },
  ]);
}
