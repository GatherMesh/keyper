import { AsyncLocalStorage } from 'node:async_hooks';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';

// ─────────────────────────────────────────────────────────────────────────────
// Admin SDK + Firestore handle (single init across the codebase)
// ─────────────────────────────────────────────────────────────────────────────
initializeApp();
/** The raw Firestore root — for the few tenant-independent collections only
 *  (orgs, admins, apiKeys lookup, firmware catalog). Everything else goes via `db`. */
export const root = getFirestore();
// Optional fields (validFrom/validTo, payloads) are routinely undefined; let the
// SDK drop them rather than throw mid-reconcile.
root.settings({ ignoreUndefinedProperties: true });

// ─────────────────────────────────────────────────────────────────────────────
// Multi-tenancy. Every tenant's data lives under orgs/{orgId}/…; the org is
// ambient per request/trigger (AsyncLocalStorage) so handlers address
// collections by their relative path exactly as before. Entry points (HTTP
// middleware, Firestore triggers, schedulers, callables) establish it with
// `withOrg`; a `db` access outside any org context throws rather than leaking
// into a shared root.
// ─────────────────────────────────────────────────────────────────────────────
const orgCtx = new AsyncLocalStorage<string>();

export function withOrg<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  if (!orgId) throw new Error('withOrg: empty orgId');
  return orgCtx.run(orgId, fn);
}

export function currentOrg(): string {
  const id = orgCtx.getStore();
  if (!id) throw new Error('Firestore access outside an org context');
  return id;
}

/** Every org's id — for the scheduled sweeps, which fan out per tenant. */
export async function allOrgIds(): Promise<string[]> {
  return (await root.collection('orgs').select().get()).docs.map((d) => d.id);
}

/**
 * The org a signed-in admin belongs to, or an `unauthenticated`/`permission-denied`
 * HttpsError. Mirrors firestore.rules isAdmin(): non-anonymous + an admins/{uid}
 * profile with the admin flag (legacy docs: a recognised role) + an orgId.
 */
export async function callerOrgId(
  auth: { uid: string; token: { firebase?: { sign_in_provider?: string } } } | undefined,
  requestedOrgId?: unknown,
): Promise<string> {
  if (!auth || auth.token.firebase?.sign_in_provider === 'anonymous') {
    throw new HttpsError('unauthenticated', 'sign-in required');
  }
  const d = (await root.doc(`admins/${auth.uid}`).get()).data();
  const isAdmin =
    d?.admin === true || d?.superadmin === true || ['Owner', 'Administrator', 'Operator'].includes(d?.role);
  if (!isAdmin || typeof d?.orgId !== 'string' || !d.orgId) {
    throw new HttpsError('permission-denied', 'not an administrator');
  }
  // A platform admin (console-set flag) may act in any org they name.
  if (typeof requestedOrgId === 'string' && requestedOrgId && requestedOrgId !== d.orgId) {
    if (d.platformAdmin !== true) throw new HttpsError('permission-denied', 'not a platform admin');
    return requestedOrgId;
  }
  return d.orgId;
}

/** Org-scoped Firestore handle: paths are relative to orgs/{currentOrg()}/. */
export const db = {
  doc: (path: string) => root.doc(`orgs/${currentOrg()}/${path}`),
  collection: (path: string) => root.collection(`orgs/${currentOrg()}/${path}`),
  batch: () => root.batch(),
  runTransaction: root.runTransaction.bind(root),
  getAll: root.getAll.bind(root),
};

// Firestore lives in australia-southeast1; every function (especially the
// Firestore-trigger reconciler, which needs Eventarc in the DB region) is
// pinned here.
export const REGION = 'australia-southeast1';

// Default tenant timezone — used when an org doc carries no `timezone`.
// Access-code / booking windows are stored as local wall-clock strings
// ("YYYY-MM-DDTHH:mm"), so anything server-side that asks "is this window
// active *now*?" must evaluate now in the org's zone (see `orgTz`).
export const DEFAULT_TZ = 'Australia/Brisbane';

const tzCache = new Map<string, { tz: string; until: number }>();
/** The current org's IANA timezone (orgs/{id}.timezone), cached per instance. */
export async function orgTz(): Promise<string> {
  const id = currentOrg();
  const hit = tzCache.get(id);
  if (hit && hit.until > Date.now()) return hit.tz;
  const tz = (await root.doc(`orgs/${id}`).get()).get('timezone');
  const out = typeof tz === 'string' && tz ? tz : DEFAULT_TZ;
  // Reject invalid stored settings before using them to set physical lock clocks.
  new Intl.DateTimeFormat('en', { timeZone: out });
  tzCache.set(id, { tz: out, until: Date.now() + 5 * 60_000 });
  return out;
}

/** The org's current local hour (0–23). For hourly schedulers that act "at 08:00 local". */
export async function orgLocalHour(): Promise<number> {
  return Number(new Date().toLocaleString('en-GB', { timeZone: await orgTz(), hour: '2-digit', hour12: false })) % 24;
}

// ─────────────────────────────────────────────────────────────────────────────
// Gateway loop-timing defaults — served from GET /gateway-config, overridden by
// whatever the admin UI has saved to config/gateway (see api.ts). Mirrors the
// firmware's own #define fallbacks (gateway/include/config.example.h) so a
// gateway that has never reached the backend still boots with sane values.
// ─────────────────────────────────────────────────────────────────────────────
export const GATEWAY_CONFIG_DEFAULTS = {
  POLL_INTERVAL_MS: 15000,
  BLE_TX_LOG: false,
  /**
   * Max ops handed to a gateway per lock per claim (config/gateway.opsPerJob).
   * Enforced server-side when a job is leased — a 100-op backlog goes out as
   * capped batches across successive polls instead of one marathon BLE session.
   */
  OPS_PER_JOB: 10,
  /**
   * Claim floor (config/gateway.claimRssiFloor), in dBm. A gateway becomes a
   * candidate for a lock only when it hears the lock at or above this (less
   * negative = stronger). A weaker sighting is still recorded (the lock shows
   * under the gateway with its dBm), but the lock's pending ops wait for a
   * gateway that hears it better. The ESP32 radio bottoms out near -97, so
   * -100 effectively switches the floor off.
   */
  CLAIM_RSSI_FLOOR: -90,
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// Tunable parameters (defaults from the spec). All durations in SECONDS.
// ─────────────────────────────────────────────────────────────────────────────
export const CONFIG = {
  /** Auto-frees a job if the holding gateway dies. > worst-case BLE session. */
  LEASE_TTL: 150, // 2.5 min
  /** First retry interval. */
  BASE_BACKOFF: 30,
  /** Exponential growth per attempt. */
  BACKOFF_FACTOR: 2,
  /** Cap so a recovered lock is re-serviced promptly. */
  MAX_BACKOFF: 600, // 10 min
  /** Full jitter band: availableAt = now + rand(0.5,1.0) * backoff. */
  JITTER_MIN: 0.5,
  JITTER_MAX: 1.0,
  /** Park a poison op after this many failed attempts. */
  OP_MAX_ATTEMPTS: 5,
  /** Unreachable-alert threshold. Loose on purpose — don't alert on a transient drop. */
  REACH_WINDOW: 3600, // 1 h
  /**
   * Candidacy recency for the CLAIM path. A gateway BLE-scans roughly once a
   * minute (see gateway POLL_INTERVAL_MS); if a lock hasn't turned up in a
   * gateway's own sightings within a few scan cycles, it's already very likely
   * out of that gateway's range, so keep this tight — REACH_WINDOW is for the
   * separate (deliberately slow) unreachable-lock *alert*, not for deciding
   * whether to hand this gateway another doomed job.
   */
  CANDIDATE_STALE: 240, // 4 min
  /** Gateways execute BLE sessions serially. Lease one lock at a time to bound
   * response/decoder memory and avoid expiring leases on waiting jobs. */
  CLAIM_LIMIT: 1,
  /**
   * Skip re-writing a lock's sighting (lastSeen + this gateway's rssi) if this
   * gateway's own entry is fresher than this. Every skipped write also saves a
   * read on each open dashboard tab's lockState listener. Candidate locks are
   * exempt from the full window — their sighting timestamp must stay fresher
   * than CANDIDATE_STALE or the claim path prunes them, so they refresh at
   * CANDIDATE_STALE/2 instead (see backoff.ts sightingUpdate).
   * Must stay well under the client's LOCK_ONLINE_WINDOW_MS (1 h).
   */
  HEARTBEAT_DEBOUNCE: 300, // 5 min
  /**
   * How often a /jobs poll does the full-fat work: re-reading the gateway doc
   * and every sighted lock doc (bleName refresh, re-discovery of a deleted
   * lock doc), and running the claim query even when no sighted lockState
   * looks claimable (catching candidates absent from this poll's sightings).
   * In between, polls only read the sighted lockState docs — the claim query
   * still runs immediately whenever one of them shows due pending work, so
   * job-pickup latency stays at one poll interval.
   */
  BACKSTOP_INTERVAL: 300, // 5 min
  /** How long a verified minted API key is trusted in-memory before re-reading
   *  the apiKeys collection. Revocation takes up to this long to propagate. */
  AUTH_CACHE_TTL: 300, // 5 min
  /**
   * Cap on the battery-level history kept inline on locks/{mac}. The daily sweep
   * yields ~1 reading/lock/day, so this holds ~6 months — plenty for a discharge
   * trend while keeping the doc small. Oldest readings fall off the front.
   */
  BATTERY_HISTORY_MAX: 180,
  /**
   * How long a parked op sits out before the reconciler lets it retry (with a
   * fresh attempt budget). Parking exists to break the fail→park→re-emit hot
   * loop, not to give up on the credential — a status-0 rejection is often
   * environmental (lock table full, stale phantom entry) and can clear later.
   * Cancelled parks never expire. Only needs to be ≫ the poll interval to kill
   * the hot loop (which ran at ~15s); parked jobs are only revived by the 15-min
   * reconcile sweep anyway, so effective retry latency is PARK_RETRY..+15 min.
   */
  PARK_RETRY: 600,
  /**
   * Cap on log lines accepted in ONE POST /gateway-logs batch. A healthy gateway
   * uploads ~30 lines every 30s; the cap only bites when one ships a backlog after
   * an outage, where the newest lines are the ones worth keeping.
   */
  LOG_LINES_PER_BATCH: 500,
  /**
   * How long gateway log batches are kept (see pruneGatewayLogs). Long enough to
   * investigate yesterday's failures, short enough that the subcollection doesn't
   * grow without bound at ~2,880 batches/gateway/day.
   */
  LOG_RETENTION: 172800, // 48 h
} as const;
