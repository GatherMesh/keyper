import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { db, CONFIG } from './config.js';
import { reconcileLock } from './reconcile.js';
import type { LockState } from './types.js';

function toMs(v: unknown): number | null {
  return v instanceof Timestamp ? v.toMillis() : null;
}

/**
 * Unreachable-lock sweep. Scans lockState, flags locks not seen within
 * REACH_WINDOW, and debounces via alertState (fire only on ok→unreachable,
 * clear on recovery). Severity is boosted when an unreachable lock is sitting on
 * pending ops — a stuck revocation on an unreachable door is the dangerous case.
 *
 * Freshly-provisioned locks (null lastSeen) are handled explicitly: they alert
 * only once they've been waiting longer than REACH_WINDOW since provisioning, so
 * they neither spuriously alert nor hide forever.
 *
 * A full scan (not a range query) is used deliberately: it correctly includes
 * never-seen locks, and the lock fleet is small enough that this is cheap.
 */
export async function runUnreachableSweep(): Promise<{
  alerted: number;
  cleared: number;
  scanned: number;
}> {
  const now = Timestamp.now();
  const cutoffMs = now.toMillis() - CONFIG.REACH_WINDOW * 1000;
  const all = await db.collection('lockState').get();

  const batch = db.batch();
  let alerted = 0;
  let cleared = 0;

  for (const doc of all.docs) {
    const s = doc.data() as LockState & { updatedAt?: Timestamp };
    const lastSeenMs = toMs(s.lastSeen);
    const neverSeen = lastSeenMs === null;
    const provisionedMs = toMs((s as { updatedAt?: Timestamp }).updatedAt);

    // For seen locks, staleness is measured from lastSeen; for never-seen locks,
    // from when they were provisioned (so brand-new locks get a grace window).
    const staleSince = neverSeen ? provisionedMs : lastSeenMs;
    const unreachable = staleSince !== null && staleSince <= cutoffMs;

    const cur = s.alertState ?? 'ok';
    const pendingOps =
      s.status === 'pending' ? (s.ops?.filter((o) => o.state === 'pending').length ?? 0) : 0;

    if (unreachable && cur !== 'unreachable') {
      const severity = pendingOps > 0 ? 'critical' : 'warning';
      batch.update(doc.ref, {
        alertState: 'unreachable',
        alertSeverity: severity,
        alertAt: FieldValue.serverTimestamp(),
        alertPendingOps: pendingOps,
      });
      // Real alerting (email/Slack/PagerDuty) hooks in here.
      console.warn(
        `[unreachable-sweep] ALERT ${doc.id} severity=${severity} pendingOps=${pendingOps}`,
      );
      alerted++;
    } else if (!unreachable && cur === 'unreachable') {
      batch.update(doc.ref, { alertState: 'ok', recoveredAt: FieldValue.serverTimestamp() });
      console.info(`[unreachable-sweep] RECOVERED ${doc.id}`);
      cleared++;
    }
  }

  if (alerted || cleared) await batch.commit();
  return { alerted, cleared, scanned: all.size };
}

/**
 * Prune gateway log batches older than LOG_RETENTION. Gateways append one batch per
 * upload (~2,880/day each), so without this the subcollection grows forever. Runs
 * per gateway with a bounded page size — the delete is idempotent, so whatever a run
 * doesn't get to is picked up by the next one.
 */
export async function pruneGatewayLogs(): Promise<{ gateways: number; deleted: number }> {
  const cutoff = Timestamp.fromMillis(Date.now() - CONFIG.LOG_RETENTION * 1000);
  const gateways = await db.collection('gateways').get();
  let deleted = 0;
  for (const gw of gateways.docs) {
    const stale = await gw.ref
      .collection('logs')
      .where('at', '<=', cutoff)
      .orderBy('at', 'asc')
      .limit(400)
      .get();
    if (stale.empty) continue;
    const batch = db.batch();
    stale.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    deleted += stale.size;
  }
  return { gateways: gateways.size, deleted };
}

/**
 * Scheduled reconcile sweep. Re-diffs every lock that carries a desired state.
 * This is the periodic self-healing path: lost report results, dropped ops, and
 * crashed sessions are all corrected here, because reconcileLock recomputes the
 * diff (and skips any lock with a job already in flight).
 */
export async function runReconcileSweep(): Promise<{ reconciled: number; jobsWritten: number }> {
  const locks = await db.collection('locks').get();
  let reconciled = 0;
  let jobsWritten = 0;
  for (const doc of locks.docs) {
    if (!doc.data()?.desired) continue; // only control-plane locks with intent
    reconciled++;
    const r = await reconcileLock(doc.id).catch((e) => {
      console.error('[reconcile-sweep] failed', doc.id, e);
      return null;
    });
    if (r?.wrote && r.ops > 0) jobsWritten++;
  }
  return { reconciled, jobsWritten };
}

/**
 * Unadopted-lock prune. Discovered-but-unadopted locks are just "what's in BLE
 * range right now"; once a lock stops being sighted for STALE ms its doc (and
 * lockState, so the next sighting re-discovers it straight away) is deleted.
 */
export async function pruneUnadoptedLocks(): Promise<{ pruned: number }> {
  const STALE = 5 * 60 * 1000;
  const cutoff = Timestamp.now().toMillis() - STALE;
  const locks = await db.collection('locks').where('adopted', '==', false).get();
  if (locks.empty) return { pruned: 0 };
  const states = await db.getAll(...locks.docs.map((d) => db.doc(`lockState/${d.id}`)));
  const batch = db.batch();
  let pruned = 0;
  locks.docs.forEach((d, i) => {
    const lastSeen = toMs(states[i]?.get('lastSeen')) ?? toMs(d.get('discoveredAt')) ?? 0;
    if (d.get('deletedAt')) return; // soft-deleted: kept so re-adoption restores it
    if (lastSeen > cutoff) return;
    batch.delete(d.ref);
    batch.delete(db.doc(`lockState/${d.id}`));
    pruned++;
  });
  if (pruned) await batch.commit();
  return { pruned };
}
