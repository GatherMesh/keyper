import { Timestamp, FieldValue } from 'firebase-admin/firestore';
import { db, CONFIG } from './config.js';
import {
  type ActualCredential,
  type CredType,
  type DesiredCredential,
  type DesiredState,
  type LockState,
  type Op,
  ensureAction,
  removeAction,
  isOneShot,
} from './types.js';

function ensureOp(credId: string, cred: DesiredCredential, knownMac: string | null): Op {
  return {
    opId: `${credId}:ensure`,
    credId,
    action: ensureAction(cred.type),
    payload: {
      value: cred.value,
      validFrom: cred.validFrom ?? null,
      validTo: cred.validTo ?? null,
      cycle: cred.cycle ?? null,
    },
    ttlockId: knownMac,
    state: 'pending',
    attempts: 0,
    lastError: null,
    result: null,
  };
}

function removeOp(
  credId: string,
  type: CredType,
  mac: string | null,
  value: string | number | undefined,
): Op {
  return {
    opId: `${credId}:remove`,
    credId,
    action: removeAction(type),
    // TTLock deletes by value (code/card number), so the remove must carry it — including
    // for orphans, where the value comes from `actual` (the gateway never sent the code back).
    payload: value === undefined ? null : { value },
    ttlockId: mac,
    state: 'pending',
    attempts: 0,
    lastError: null,
    result: null,
  };
}

/**
 * A passcode whose ON-LOCK validity window has lapsed is dead on the device: the
 * lock enforces the window itself (and TTLock firmware purges lapsed period
 * passcodes on its own). Emitting a remove op for it buys nothing — worse, the
 * delete often targets a code the lock no longer holds, fails, gets retried,
 * parks, and is resurrected by the next reconcile sweep forever, wedging the
 * lock's whole job queue (one job per lock). Such credentials are FORGOTTEN
 * instead: actual flips to absent with no gateway traffic.
 *
 * Only passcodes qualify, and only by the window recorded in `actual` at ensure
 * time (what the lock really enforces — desired's window may have been edited
 * since). Cards never qualify: the gateway writes them with a permanent on-lock
 * window (addICCardByNumber), so an "expired" card still opens the door until a
 * remove op deletes it.
 */
function lapsedOnLock(actual: ActualCredential, now: Timestamp): boolean {
  return (
    (actual.type ?? 'passcode') === 'passcode' &&
    actual.validTo instanceof Timestamp &&
    actual.validTo.toMillis() <= now.toMillis()
  );
}

export interface Diff {
  /** Gateway ops, ordered DELETES FIRST, then ensures. */
  ops: Op[];
  /** credIds of lapsed on-lock passcodes to mark absent without any op. */
  forget: string[];
  /** Fingerprints to mark active without any op — the template was enrolled AT
   *  the lock over BLE (see EnrollAtLockDialog), so no gateway op can create it;
   *  emitting an ensure just makes every gateway fail "unsupported action". The
   *  recorded value keeps a later remove_fingerprint (delete by number) possible. */
  enrol: Array<{ credId: string; value: string }>;
}

/**
 * The diff. Pure function of (desired, actual) — never reads the stored delta;
 * it is recomputed every reconcile, which is what gives coalescing for free.
 */
export function computeOps(
  desired: DesiredState | undefined,
  actualCreds: Record<string, ActualCredential>,
  now: Timestamp = Timestamp.now(),
): Diff {
  const removes: Op[] = [];
  const ensures: Op[] = [];
  const forget: string[] = [];
  const enrol: Diff['enrol'] = [];
  const desiredCreds = desired?.credentials ?? {};

  for (const [credId, cred] of Object.entries(desiredCreds)) {
    const expired = !!cred.validTo && cred.validTo.toMillis() <= now.toMillis();
    const shouldExist = cred.present && !expired;
    const actual = actualCreds[credId];
    const isActive = actual?.status === 'active';

    if (shouldExist && !isActive) {
      if (cred.type === 'fingerprint') enrol.push({ credId, value: cred.value });
      else ensures.push(ensureOp(credId, cred, actual?.ttlockId ?? null));
    } else if (!shouldExist && isActive) {
      if (lapsedOnLock(actual!, now)) {
        forget.push(credId);
      } else {
        // Prefer the value confirmed on the lock; fall back to desired (still known here).
        removes.push(removeOp(credId, cred.type, actual!.ttlockId, actual!.value ?? cred.value));
      }
    }
  }

  // Active on the lock but unknown to desired → revoked or orphaned. Remove it by the
  // value we recorded in `actual` when it was added (the only place it survives) —
  // unless its on-lock window has lapsed anyway (forget, as above).
  for (const [credId, actual] of Object.entries(actualCreds)) {
    if (actual.status !== 'active' || desiredCreds[credId]) continue;
    if (lapsedOnLock(actual, now)) forget.push(credId);
    else removes.push(removeOp(credId, actual.type ?? 'passcode', actual.ttlockId, actual.value));
  }

  return { ops: [...removes, ...ensures], forget, enrol };
}

/**
 * Reconcile a single lock: read desired (locks/{id}) + actual (lockState/{id}),
 * diff, and materialise a fresh job onto lockState — but ONLY when the lock has
 * no active job (status != "pending"). Anything that arrives mid-session is
 * caught on the next reconcile after the current job finishes; nothing is lost.
 * Runs in a transaction so it never clobbers a concurrent report.
 */
export async function reconcileLock(
  lockId: string,
): Promise<{ wrote: boolean; ops: number; reason: string }> {
  const lockSnap = await db.doc(`locks/${lockId}`).get();
  // A discovered lock (adopted === false) holds no admin credentials and may have
  // an adopt job queued on lockState — never materialise credential ops for it or
  // clobber its adopt job. Locks predating adoption (no `adopted` field) proceed.
  if (lockSnap.exists && lockSnap.data()?.adopted === false) {
    return { wrote: false, ops: 0, reason: 'not-adopted' };
  }
  const desired = lockSnap.exists
    ? (lockSnap.data()?.desired as DesiredState | undefined)
    : undefined;
  const stateRef = db.doc(`lockState/${lockId}`);

  return db.runTransaction(async (t) => {
    const stateSnap = await t.get(stateRef);
    const state = stateSnap.data() as LockState | undefined;
    const now = Timestamp.now();

    // One job per lock — never disturb a session a gateway is actively running.
    // A job is in-flight only while its lease is LIVE: lockedBy set and
    // availableAt (the lease expiry while held) still in the future. lockedBy
    // alone can't be trusted — it is never cleared when the holding gateway
    // dies, so treating it (or attempt > 0) as in-flight used to wedge the job
    // forever: a desired change (e.g. revoking every queued credential) could
    // never drop its stale ops, and the 15-min sweep skipped it too. Rebuilding
    // after a lapsed lease is safe: the write below nulls lockedBy, so a zombie
    // gateway's late report fails the lease-holder check and is rejected.
    const leaseLive =
      state?.lockedBy != null &&
      state.availableAt instanceof Timestamp &&
      state.availableAt.toMillis() > now.toMillis();
    if (state?.status === 'pending' && leaseLive) {
      return { wrote: false, ops: state.ops?.length ?? 0, reason: 'job-in-flight' };
    }

    // Rebuilding a between-attempts job (claimed before, currently backing off)
    // must keep its backoff clock and attempt count — otherwise every desired
    // write would grant a failing lock a fresh immediate claim, defeating the
    // report-time backoff. A lapsed availableAt carries forward as "now".
    const carriedAttempt = state?.status === 'pending' ? (state.attempt ?? 0) : 0;
    const carriedAvailableAt =
      state?.status === 'pending' &&
      state.lockedBy == null &&
      state.availableAt instanceof Timestamp &&
      state.availableAt.toMillis() > now.toMillis()
        ? state.availableAt
        : now;

    const actualCreds = state?.actual?.credentials ?? {};
    // One-shot ops (remote unlock, battery read) aren't derived from the credential
    // diff, so recomputing the diff would otherwise drop a queued one. Carry any
    // that are still pending — the in-flight guard above already protects a claimed
    // job, so this only matters for an untouched job a sweep re-diffs.
    const carry = (state?.ops ?? []).filter((o) => o.state === 'pending' && isOneShot(o.action));
    const diff = computeOps(desired, actualCreds);

    // Parked ops SUPPRESS the identical op computeOps regenerates — but only for
    // CONFIG.PARK_RETRY. Parking is decided from a lock-side rejection (status 0)
    // or a spent attempt budget, but the diff is a pure function of (desired,
    // actual) — a parked op never touches `actual`, so an unsuppressed re-diff
    // re-emits it with a fresh attempt budget, `attempt: 0` and `availableAt: now`.
    // Together with the post-report reconcile (which runs for `parked` too) that
    // closes a hot loop: fail → park → re-emit → claim immediately → fail, at full
    // poll rate forever, flooding the shared radio and taking other locks' jobs
    // down with it. The park is therefore a COOLDOWN, not a grave: once parkedAt is
    // older than PARK_RETRY the suppression lapses and the regenerated twin runs
    // again — a status-0 rejection is often environmental (full slot table, stale
    // phantom entry) and can clear later. Admin cancellations never expire — only
    // an intent change or another admin action restarts those. A legacy park with
    // no parkedAt stamp expires immediately (one retry, then it re-parks WITH the
    // stamp, so this can't re-open the hot loop).
    const holdsPark = (o: Op) =>
      o.state === 'parked' &&
      (o.cancelled === true ||
        (o.parkedAt instanceof Timestamp &&
          now.toMillis() - o.parkedAt.toMillis() < CONFIG.PARK_RETRY * 1000));
    const opKey = (o: Op) => `${o.opId}|${JSON.stringify(o.payload ?? null)}`;
    const parked = (state?.ops ?? []).filter(holdsPark);
    const parkedKeys = new Set(parked.map(opKey));
    const fresh = diff.ops.filter((o) => !parkedKeys.has(opKey(o)));
    const freshIds = new Set(fresh.map((o) => o.opId));
    const held = parked.filter((o) => !freshIds.has(o.opId));
    const ops = [...carry, ...held, ...fresh];

    // Credentials settled without gateway traffic (deep merge — sibling
    // credentials survive): lapsed on-lock passcodes flip absent (see
    // lapsedOnLock); at-the-lock fingerprint enrolments flip active (see
    // Diff.enrol — mirrors what /jobs/report records for a confirmed create).
    const settled = Object.fromEntries([
      ...diff.forget.map((credId) => [
        credId,
        { status: 'absent', confirmedBy: 'reconciler:lapsed', confirmedAt: Timestamp.now() },
      ]),
      ...diff.enrol.map(({ credId, value }) => [
        credId,
        {
          status: 'active',
          type: 'fingerprint',
          value,
          ttlockId: null,
          confirmedBy: 'reconciler:enrolled-at-lock',
          confirmedAt: Timestamp.now(),
        },
      ]),
    ]);
    const forgetPatch = Object.keys(settled).length ? { actual: { credentials: settled } } : {};

    // Nothing CLAIMABLE left. Held parked ops are kept on the doc (so the UI still
    // shows why they failed, and so they keep suppressing their regenerated twins)
    // but the job must not read `pending` — the claim path would hand a gateway a
    // job whose ops all filter out, i.e. an empty session on a loop.
    if (!ops.some((o) => o.state === 'pending')) {
      // Avoid creating an empty doc for a lock we've never seen.
      if (!stateSnap.exists) return { wrote: false, ops: 0, reason: 'nothing-to-do-no-doc' };
      t.set(
        stateRef,
        {
          lockId,
          status: ops.length ? 'parked' : 'done',
          ops,
          lockedBy: null,
          updatedAt: FieldValue.serverTimestamp(),
          ...forgetPatch,
        },
        { merge: true },
      );
      return {
        wrote: true,
        ops: ops.length,
        reason: ops.length
          ? 'parked-held'
          : Object.keys(settled).length
            ? 'converged-settled'
            : 'converged',
      };
    }

    t.set(
      stateRef,
      {
        lockId,
        status: 'pending',
        // A fresh job is claimable immediately; a rebuilt backing-off job keeps
        // its clock (see carriedAvailableAt) — backoff is set at report time.
        availableAt: carriedAvailableAt,
        attempt: carriedAttempt,
        lockedBy: null,
        ops,
        alertState: state?.alertState ?? 'ok',
        updatedAt: FieldValue.serverTimestamp(),
        ...forgetPatch,
      },
      { merge: true },
    );
    return { wrote: true, ops: ops.length, reason: 'job-created' };
  });
}
