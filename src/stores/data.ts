import { defineStore } from 'pinia';
import { ref, computed, type Ref } from 'vue';
import { collection, onSnapshot, query, where, Timestamp } from 'firebase/firestore';
import { db, orgId, orgRef } from '@/services/firebase';
import { orgDocRef, syncConfigRef, gatewayConfigRef, type OrgDoc } from '@/services/org';
import type {
  Zone,
  Gateway,
  Lock,
  FsTimestamp,
  Booking,
  User,
  Admin,
  AccessCard,
  AccessCode,
  AccessHours,
  PassageSchedule,
  ApiKey,
  Fingerprint,
  LogEntry,
  SyncConfig,
  LockState,
  WifiNetwork,
  GatewayConfig,
  FirmwareImage,
} from '@/data/access-control';

type Sortable = { id?: string | number; seq?: number; [key: string]: unknown };

/** Stable ordering: by `seq` when present, otherwise a natural id compare. */
function bySeqOrId(a: Sortable, b: Sortable): number {
  if (typeof a.seq === 'number' && typeof b.seq === 'number') return a.seq - b.seq;
  return String(a.id ?? '').localeCompare(String(b.id ?? ''), undefined, { numeric: true });
}

/**
 * Newest first by `createdAt`. Seeded rows carry no `createdAt` (just a `seq`)
 * and sort after admin-added ones, falling back to `seq`/id for a stable order.
 */
function byNewest(a: Sortable, b: Sortable): number {
  const at = (a.createdAt as { seconds?: number } | undefined)?.seconds;
  const bt = (b.createdAt as { seconds?: number } | undefined)?.seconds;
  if (typeof at === 'number' && typeof bt === 'number') return bt - at;
  if (typeof at === 'number') return -1;
  if (typeof bt === 'number') return 1;
  return bySeqOrId(a, b);
}

/**
 * Access codes/cards chronologically by window start (datetime-local strings
 * sort lexicographically), open-ended entries last, newest-created as the
 * tiebreak — so a monthly batch lists July, August, … in order.
 */
function byWindowStart(
  a: AccessCode | AccessCard | Fingerprint,
  b: AccessCode | AccessCard | Fingerprint,
): number {
  if (a.start && b.start && a.start !== b.start) return a.start.localeCompare(b.start);
  if (a.start && !b.start) return -1;
  if (!a.start && b.start) return 1;
  return byNewest({ ...a }, { ...b });
}

/**
 * A gateway is "online" if it polled `/jobs` within this window. Matches the
 * backend's LEASE_TTL (functions config) — the silence after which it frees a
 * dead gateway's jobs — so the UI and the backend agree on liveness.
 */
const GATEWAY_ONLINE_WINDOW_MS = 150_000;
/**
 * A lock is "online" if a gateway heard it within this window. Matches the
 * backend's REACH_WINDOW (functions config) — the staleness after which
 * `unreachableSweep` flags a lock `unreachable` — so the UI and the backend
 * agree on liveness.
 */
const LOCK_ONLINE_WINDOW_MS = 3_600_000;
/**
 * How recently a gateway must have heard a lock for it to count as "on" that
 * gateway. Matches the reach window — a lock the gateway stopped hearing this
 * long ago has roamed away and drops off its list.
 */
const GATEWAY_SEEN_WINDOW_MS = LOCK_ONLINE_WINDOW_MS;
/** A lock at or below this battery % shows "Battery low" while still reachable. */
const LOCK_BATTERY_LOW_PCT = 20;
/** How often the derived-status clock ticks, so silent devices fall offline. */
const STATUS_TICK_MS = 15_000;

/**
 * Derive a gateway's live status from its heartbeat. Every authenticated API
 * call a gateway makes stamps `lastSeen` (functions auth.ts) but no `status`,
 * so online/offline is a function of heartbeat freshness, not a stored field.
 * Seeded gateways have no `lastSeen` and keep their hardcoded `status`.
 */
function deriveGatewayStatus(g: Gateway, nowMs: number): Gateway {
  if (!(g.lastSeen instanceof Timestamp)) return g;
  return {
    ...g,
    status: nowMs - g.lastSeen.toMillis() <= GATEWAY_ONLINE_WINDOW_MS ? 'online' : 'offline',
  };
}

/**
 * Derive a lock's live status from when a gateway last heard it. Like gateways,
 * a lock's reachability is a function of heartbeat freshness — gateways stream
 * sightings into `lockState/{id}.lastSeen`, but nothing reconciles them back
 * onto the lock's stored `status`, so the stored value goes stale (a lock the
 * gateways are actively hearing keeps reading "offline"). A reachable lock is
 * "low" when its battery is depleted, else "online". Locks with no live
 * `lockState` (seed-only demo) keep their stored `status`.
 */
function deriveLockStatus(l: Lock, state: LockState | undefined, nowMs: number): Lock {
  const lastSeen = state?.lastSeen;
  if (!(lastSeen instanceof Timestamp)) return l;
  if (nowMs - lastSeen.toMillis() > LOCK_ONLINE_WINDOW_MS) return { ...l, status: 'offline' };
  return { ...l, status: l.battery <= LOCK_BATTERY_LOW_PCT ? 'low' : 'online' };
}

/**
 * Live access-control data, streamed from Firestore via onSnapshot. Replaces
 * the static mock arrays — every page reads from here, so the UI updates in
 * real time (including right after seeding).
 */
export const useDataStore = defineStore('data', () => {
  const zones = ref<Zone[]>([]);
  const gatewaysRaw = ref<Gateway[]>([]);
  const locksRaw = ref<Lock[]>([]);
  const lockStates = ref<LockState[]>([]);
  const bookings = ref<Booking[]>([]);
  const users = ref<User[]>([]);
  const admins = ref<Admin[]>([]);
  const adminsLoaded = ref(false);
  const apiKeys = ref<ApiKey[]>([]);
  const logs = ref<LogEntry[]>([]);
  const wifiNetworks = ref<WifiNetwork[]>([]);
  const accessCodes = ref<AccessCode[]>([]);
  const accessCards = ref<AccessCard[]>([]);
  const accessHours = ref<AccessHours[]>([]);
  const passageSchedules = ref<PassageSchedule[]>([]);
  const fingerprints = ref<Fingerprint[]>([]);
  const firmwareImages = ref<FirmwareImage[]>([]);

  const syncConfig = ref<SyncConfig | null>(null);
  const gatewayConfig = ref<GatewayConfig | null>(null);

  // The tenant record (orgs/{orgId}).
  const orgDoc = ref<OrgDoc | null>(null);
  const orgLoaded = ref(false);

  // Clock that advances on an interval so derived device status re-evaluates
  // over time — a device that stops reporting falls offline without any write.
  const now = ref(Date.now());
  // Gateways with status derived from their `/jobs` heartbeat (see deriveGatewayStatus).
  const gateways = computed(() => gatewaysRaw.value.map((g) => deriveGatewayStatus(g, now.value)));
  // Locks with status derived from gateway sightings (see deriveLockStatus).
  // Soft-deleted locks are hidden everywhere until they're adoptable again
  // (factory reset + heard in setting mode), when they resurface under Unadopted.
  const locks = computed(() =>
    locksRaw.value.filter((l) => !l.deletedAt || l.settingMode !== false).map((l) =>
      deriveLockStatus(
        l,
        lockStates.value.find((s) => s.id === l.id),
        now.value,
      ),
    ),
  );

  let started = false;
  let startedPrivate = false;
  // Unsubscribe handles for the control-plane streams, so they can be torn down
  // when the session drops back to anonymous (logout) — otherwise they'd linger
  // under the anonymous token, be denied by the isAdmin() rules, and die without
  // recovering on the next admin login.
  let privateUnsubs: Array<() => void> = [];

  function bind<T>(
    name: string,
    target: Ref<T[]>,
    sort: (a: T, b: T) => number,
    loaded?: Ref<boolean>,
  ) {
    return onSnapshot(collection(orgRef(), name), (snap) => {
      target.value = (snap.docs.map((d) => d.data()) as T[]).sort(sort);
      if (loaded) loaded.value = true;
    });
  }

  /** Start the derived-status clock. Idempotent. */
  function init() {
    if (started) return;
    started = true;
    setInterval(() => {
      now.value = Date.now();
    }, STATUS_TICK_MS);
  }

  /**
   * Begin streaming the org's control-plane collections. Call ONLY once a real
   * (non-anonymous) admin is signed in AND their org is known (auth store
   * `orgId`) — the inOrg() Firestore rules deny these otherwise, and a denied
   * listener dies permanently rather than recovering on auth change.
   * Idempotent; paired with `stopPrivate`.
   */
  function initPrivate() {
    if (startedPrivate) return;
    startedPrivate = true;
    privateUnsubs = [
      onSnapshot(orgDocRef(), (snap) => {
        orgDoc.value = snap.exists() ? snap.data() : null;
        orgLoaded.value = true;
      }),
      bind('zones', zones, bySeqOrId),
      bind('gateways', gatewaysRaw, bySeqOrId),
      bind('locks', locksRaw, bySeqOrId),
      // lockState docs are written by Cloud Functions and keyed by lockId (no `id`
      // field of their own), so capture the doc id explicitly.
      onSnapshot(collection(orgRef(), 'lockState'), (snap) => {
        lockStates.value = snap.docs.map((d) => ({ id: d.id, ...d.data() })) as LockState[];
      }),
      bind('bookings', bookings, bySeqOrId),
      bind('users', users, bySeqOrId),
      // Admin profiles are global (admins/{uid}) and bound to a tenant by
      // `orgId`; the rules only let us list our own org's rows, so the query
      // must say so.
      onSnapshot(query(collection(db, 'admins'), where('orgId', '==', orgId)), (snap) => {
        admins.value = (snap.docs.map((d) => d.data()) as Admin[]).sort((a, b) =>
          bySeqOrId({ ...a }, { ...b }),
        );
        adminsLoaded.value = true;
      }),
      // Newest key first, so a just-minted key lands at the top of the list.
      bind('apiKeys', apiKeys, (a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0)),
      // Real access records carry `at` (written by /jobs/report); derive the
      // hours-ago/when fields the pages filter and render on. Newest first.
      onSnapshot(collection(orgRef(), 'logs'), (snap) => {
        const nowMs = Date.now();
        logs.value = snap.docs
          .map((d) => {
            const e = d.data() as LogEntry;
            const ms = e.at?.toDate ? e.at.toDate().getTime() : null;
            return ms == null
              ? e
              : {
                  ...e,
                  ago: (nowMs - ms) / 3_600_000,
                  when: e.at!.toDate().toLocaleString('en-GB'),
                };
          })
          .sort((a, b) => a.ago - b.ago);
      }),
      // Newest first, so a just-added network/exclusion lands at the top.
      bind('wifiNetworks', wifiNetworks, byNewest),
      // Chronological by validity window, so monthly batches read in order.
      bind('accessCodes', accessCodes, byWindowStart),
      bind('accessCards', accessCards, byWindowStart),
      // Alphabetical — these populate a picker in the code/card dialogs.
      bind('accessHours', accessHours, (a, b) => a.name.localeCompare(b.name)),
      // Alphabetical too — a lock's windows read as a set, not a sequence.
      bind('passageSchedules', passageSchedules, (a, b) => a.name.localeCompare(b.name)),
      bind('fingerprints', fingerprints, byWindowStart),
      // OTA firmware catalog — platform-wide (top-level, not per org); newest
      // image first, so a just-published version lands at the top of each
      // board's version dropdown.
      onSnapshot(collection(db, 'firmware'), (snap) => {
        firmwareImages.value = (snap.docs.map((d) => d.data()) as FirmwareImage[]).sort((a, b) =>
          byNewest({ ...a }, { ...b }),
        );
      }),
      onSnapshot(syncConfigRef(), (snap) => {
        syncConfig.value = snap.exists() ? snap.data() : null;
      }),
      onSnapshot(gatewayConfigRef(), (snap) => {
        gatewayConfig.value = snap.exists() ? snap.data() : null;
      }),
    ];
  }

  /**
   * Tear down the control-plane streams and reset their loaded flags. Called when
   * the session drops back to anonymous (logout), so the next admin login
   * re-attaches fresh listeners under a valid token.
   */
  function stopPrivate() {
    if (!startedPrivate) return;
    startedPrivate = false;
    privateUnsubs.forEach((u) => u());
    privateUnsubs = [];
    orgDoc.value = null;
    orgLoaded.value = false;
    zones.value = [];
    gatewaysRaw.value = [];
    locksRaw.value = [];
    lockStates.value = [];
    bookings.value = [];
    users.value = [];
    admins.value = [];
    adminsLoaded.value = false;
    apiKeys.value = [];
    logs.value = [];
    wifiNetworks.value = [];
    accessCodes.value = [];
    accessCards.value = [];
    accessHours.value = [];
    passageSchedules.value = [];
    fingerprints.value = [];
    firmwareImages.value = [];
    syncConfig.value = null;
    gatewayConfig.value = null;
  }

  const org = computed(() => orgDoc.value?.name ?? '');

  // ---- Lookups (reactive: track state when used inside computeds) ----
  const lockById = (id: string) => locks.value.find((l) => l.id === id);
  const lockStateById = (id: string) => lockStates.value.find((s) => s.id === id);
  const zoneById = (id: string) => zones.value.find((z) => z.id === id);
  const zoneByName = (n: string) => zones.value.find((z) => z.name === n);
  const bookingById = (id: string) => bookings.value.find((b) => b.id === id);
  const userById = (id: string) => users.value.find((u) => u.id === id);
  const gatewayById = (id: string) => gateways.value.find((g) => g.id === id);

  const zonesForLock = (id: string) => zones.value.filter((z) => z.lockIds.includes(id));
  const locksForGateway = (name: string) => locks.value.filter((l) => l.gateway === name);
  const isRecentSighting = (at?: FsTimestamp) =>
    at instanceof Timestamp && at.toMillis() >= now.value - GATEWAY_SEEN_WINDOW_MS;
  /**
   * Locks "on" a gateway: those statically assigned to it (`lock.gateway`) plus
   * any it has heard within the reach window. A lock roams within BLE range of
   * several gateways, so a gateway's list reflects what it's actually hearing
   * now, not just its home assignments. Sightings are keyed by gateway *id*
   * (`lockState/{id}.sightings[gwId]`); the static assignment is by *name*.
   */
  const locksSeenByGateway = (gw: Gateway) => {
    return locks.value.filter((l) => {
      if (l.gateway === gw.name) return true;
      const at = lockStates.value.find((s) => s.id === l.id)?.sightings?.[gw.id]?.at;
      return isRecentSighting(at);
    });
  };
  const usersForBooking = (id: string) => users.value.filter((u) => u.bId === id);

  /**
   * A guest's access window is bound to their booking — it always reflects the
   * booking's current dates rather than the `window` stored on the user, which
   * would drift whenever the booking's window is edited (see
   * `updateBookingAccessWindow`). Hosts/staff aren't tied to a booking and keep
   * their own stored window (e.g. "Permanent"). Matches the booking-derived
   * window already shown on the zone detail page.
   */
  const accessWindowFor = (u: User) =>
    u.type === 'guest' && u.bId ? (bookingById(u.bId)?.dates ?? u.window) : u.window;

  function affectedLocks(zoneNames: string[]): number {
    const set = new Set<string>();
    zoneNames.forEach((n) => zoneByName(n)?.lockIds.forEach((id) => set.add(id)));
    return set.size;
  }

  return {
    zones,
    gateways,
    locks,
    lockStates,
    bookings,
    users,
    admins,
    adminsLoaded,
    apiKeys,
    logs,
    wifiNetworks,
    accessCodes,
    accessCards,
    accessHours,
    passageSchedules,
    fingerprints,
    firmwareImages,
    syncConfig,
    gatewayConfig,
    orgDoc,
    orgLoaded,
    org,
    init,
    initPrivate,
    stopPrivate,
    lockById,
    lockStateById,
    zoneById,
    zoneByName,
    bookingById,
    userById,
    gatewayById,
    zonesForLock,
    locksForGateway,
    isRecentSighting,
    locksSeenByGateway,
    usersForBooking,
    accessWindowFor,
    affectedLocks,
  };
});
