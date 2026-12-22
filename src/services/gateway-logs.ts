import { collection, limit, onSnapshot, orderBy, query, Timestamp } from 'firebase/firestore';
import { orgRef } from './firebase';

export interface GatewayLog {
  /** Log lines oldest-first, each already stamped `HH:MM:SS ` by the firmware. */
  lines: string[];
  /**
   * When the newest batch reached the backend — i.e. how live this view is. Left as
   * a Firestore Timestamp so it feeds `relativeTime()` like every other heartbeat.
   */
  lastUploadAt: Timestamp | null;
}

/**
 * Stream a gateway's uploaded serial log. The gateway POSTs its buffered lines to
 * /gateway-logs every ~30s and each upload lands as ONE doc under
 * `gateways/{id}/logs`, so this reads the most recent `batches` docs and flattens
 * them into a terminal-style list. ~30 lines per batch, so 80 batches ≈ 40 min of
 * history; older batches still exist until the hourly prune sweep drops them.
 *
 * Returns the unsubscribe function — call it when the view goes away.
 */
export function subscribeGatewayLogs(
  gatewayId: string,
  onUpdate: (log: GatewayLog) => void,
  batches = 80,
): () => void {
  const q = query(
    collection(orgRef(), 'gateways', gatewayId, 'logs'),
    orderBy('at', 'desc'),
    limit(batches),
  );
  return onSnapshot(q, (snap) => {
    const lines: string[] = [];
    let lastUploadAt: Timestamp | null = null;
    // Ordered newest-first so `limit` keeps the RECENT batches; render oldest-first.
    const docs = [...snap.docs].reverse();
    for (const d of docs) {
      const at = d.get('at');
      if (at instanceof Timestamp) lastUploadAt = at;
      const batch = d.get('lines');
      if (!Array.isArray(batch)) continue;
      for (const l of batch) if (typeof l === 'string') lines.push(l);
    }
    onUpdate({ lines, lastUploadAt });
  });
}
