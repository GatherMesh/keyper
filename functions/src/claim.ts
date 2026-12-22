import { FieldValue, type QueryDocumentSnapshot, type Timestamp } from 'firebase-admin/firestore';
import { leaseExpiry } from './backoff.js';
import type { LockState, Op } from './types.js';

export interface ClaimResult {
  lockId: string;
  attempt: number;
  leaseExpiresAt: Timestamp;
  ops: Op[];
}

/**
 * Atomically lease ONE job via optimistic concurrency.
 *
 * The claim query merely *selects* candidates; it does not claim them. The lease
 * is the write below, carrying a `lastUpdateTime` precondition. If another
 * gateway claimed the same job between our query and our write, the precondition
 * fails and we return null — the caller skips that job rather than double-claim.
 *
 * `attempt` increments here, at claim time, so a lock that kills every gateway
 * mid-session still escalates its backoff. The lease window (availableAt) is the
 * ONLY thing set here — backoff is computed elsewhere, at report time.
 */
export async function tryClaim(
  snap: QueryDocumentSnapshot,
  gatewayId: string,
  opsLimit = Infinity,
): Promise<ClaimResult | null> {
  const data = snap.data() as LockState;
  const attempt = (data.attempt ?? 0) + 1;
  // Hand out at most `opsLimit` pending ops per claim (config/gateway.opsPerJob).
  // Deletes-before-adds order from the reconciler is preserved by the slice; the
  // rest of the queue stays pending on the doc and goes out on later claims.
  const ops = (data.ops ?? []).filter((o) => o.state === 'pending').slice(0, opsLimit);
  const leaseExpiresAt = leaseExpiry(ops.length);
  try {
    await snap.ref.update(
      {
        lockedBy: gatewayId,
        availableAt: leaseExpiresAt,
        attempt,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { lastUpdateTime: snap.updateTime },
    );
  } catch {
    // Precondition failed → lost the race for this job. Skip it.
    return null;
  }
  return { lockId: snap.id, attempt, leaseExpiresAt, ops };
}
