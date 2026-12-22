import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { CONFIG } from './config.js';
import type { LockState } from './types.js';

/** Seconds → a Timestamp `seconds` in the future from `from` (default now). */
export function inSeconds(seconds: number, from: Timestamp = Timestamp.now()): Timestamp {
  return Timestamp.fromMillis(from.toMillis() + seconds * 1000);
}

/**
 * jitteredBackoff(attempt) — exponential backoff with full jitter, capped.
 *
 *   raw      = BASE_BACKOFF * BACKOFF_FACTOR^(attempt-1), capped at MAX_BACKOFF
 *   jittered = raw * rand(JITTER_MIN, JITTER_MAX)
 *
 * `attempt` is the per-job attempt counter (incremented at claim time), so a
 * lock that kills every gateway mid-session keeps escalating its backoff
 * instead of retrying forever at the base interval. Returns SECONDS.
 */
export function jitteredBackoff(attempt: number): number {
  const exp = Math.max(0, attempt - 1);
  const raw = Math.min(
    CONFIG.MAX_BACKOFF,
    CONFIG.BASE_BACKOFF * Math.pow(CONFIG.BACKOFF_FACTOR, exp),
  );
  const jitter = CONFIG.JITTER_MIN + Math.random() * (CONFIG.JITTER_MAX - CONFIG.JITTER_MIN);
  return raw * jitter;
}

/**
 * A fresh lease window: now + LEASE_TTL, stretched for large batches (~3s/op of
 * BLE time plus connect headroom). Set at claim time only — the gateway must NOT
 * renew mid-BLE-session: on the single-radio C3 an HTTPS call while the coex
 * arbiter holds BLE priority starves the lock connection past its supervision
 * timeout and the lock drops the link, killing the rest of the batch.
 */
export function leaseExpiry(opCount = 0, from: Timestamp = Timestamp.now()): Timestamp {
  return inSeconds(Math.max(CONFIG.LEASE_TTL, 30 + opCount * 3), from);
}

/**
 * What one gateway's sighting of a lock writes to lockState/{lockId}. `update`
 * is null when the entry the doc already holds is fresh enough to skip — the
 * read-then-debounce that keeps idle polls from rewriting every nearby doc.
 *
 * Every sighting is recorded (rssi + when) whatever its strength, so the UI can
 * list a lock under each gateway that hears it. Candidacy — the gateways the
 * claim query may hand the lock's ops to — follows the floor: join on a sighting
 * at or above it, leave (lazily, on the next weak sighting) below it; correctness
 * is held by the lease regardless. `candidate` is whether this gateway may still
 * be handed the lock this poll: at/above the floor now, or listed from before.
 *
 * A candidate's sighting timestamp is what the claim path measures against
 * CANDIDATE_STALE, so it refreshes at half that window; a sub-floor sighting is
 * display-only and gets the full heartbeat debounce.
 */
export function sightingUpdate(
  cur: LockState | undefined,
  gatewayId: string,
  rssi: number,
  floor: number,
  now: Timestamp,
): { candidate: boolean; update: Record<string, unknown> | null } {
  const isCandidate = rssi >= floor;
  const alreadyCandidate = (cur?.candidates ?? []).includes(gatewayId);
  const candidate = isCandidate || alreadyCandidate;
  const at = cur?.sightings?.[gatewayId]?.at;
  const atMs = at instanceof Timestamp ? at.toMillis() : 0;
  const debounceMs = (isCandidate ? CONFIG.CANDIDATE_STALE / 2 : CONFIG.HEARTBEAT_DEBOUNCE) * 1000;
  if (isCandidate === alreadyCandidate && now.toMillis() - atMs < debounceMs) {
    return { candidate, update: null };
  }
  // Nest under a real `sightings` map — a `"sightings.gw"` key would be a LITERAL
  // dotted field under set+merge (dot-paths only nest via update()), leaving the
  // client's `sightings` map permanently empty. merge deep-merges this map, so
  // other gateways' entries survive.
  const update: Record<string, unknown> = {
    lastSeen: now,
    sightings: { [gatewayId]: { rssi, at: now } },
  };
  if (isCandidate) update.candidates = FieldValue.arrayUnion(gatewayId);
  else if (alreadyCandidate) update.candidates = FieldValue.arrayRemove(gatewayId);
  return { candidate, update };
}
