// ------------------------------------------------------------------
// Convention Centre Access Control — domain data
// Mock dataset ported from the Claude Design prototype. Swap these
// arrays for Firestore collections when wiring the backend.
// ------------------------------------------------------------------

import type { Timestamp } from 'firebase/firestore';

export type LockStatus = 'online' | 'low' | 'offline';
export type BookingStatus = 'active' | 'upcoming' | 'past';
export type UserType = 'guest' | 'host' | 'staff';
export type LogMethod = 'code' | 'card' | 'app' | 'system';
export type LogResult = 'granted' | 'denied' | 'info';

export interface Zone {
  id: string;
  name: string;
  type: string;
  lockIds: string[];
}

export interface GatewaySettings {
  meshMode?: 'wifi' | 'mesh_wifi' | 'mesh_only';
  meshParent?: string;
  meshBackups?: string[];
  /** '' = DHCP; an IPv4 address pins the gateway to it (gateway/mask/DNS from its last DHCP lease). */
  staticIp: string;
  /** DHCP on the first join of a network, then keep that leased IP as static. */
  staticAfterFirstIp: boolean;
  /** RF switch select on boards that have one (e.g. XIAO C6); ignored elsewhere. */
  antenna?: 'internal' | 'external';
  /** Per-gateway override of the fleet-wide BLE frame trace toggle; absent = fleet default. */
  bleTxLog?: boolean;
}

/**
 * Ops aimed at the gateway ITSELF (not a lock). Queued by the portal onto
 * gateways/{id}.pendingOps; the backend hands them to the device in its next
 * /jobs poll response and clears them on delivery (at-most-once — re-click if
 * one is lost to a crash).
 */
export type GatewayOpAction = 'reboot' | 'check_config' | 'factory_reset';

export interface Gateway {
  serverProfile?: 'firebase' | 'standalone';
  standaloneBase?: string;
  profileKeyId?: string;
  profileRequest?: {
    action: 'test' | 'switch';
    status: 'queued' | 'checking' | 'saved' | 'switching' | 'failed';
    base: string;
    expiresAt: Timestamp;
  };
  meshMode?: GatewaySettings['meshMode'];
  meshChannel?: number;
  meshVia?: string;
  meshFailover?: boolean;
  meshLinkParents?: string[];
  meshPaths?: { id: string; channel: number; rssi?: number; reachable?: boolean }[];
  mqttApiKeyId?: string; // API key document ID, never the bearer token
  mqttConnected?: boolean; // subscription state at the most recent /jobs call
  id: string;
  name: string;
  ip: string;
  status: LockStatus;
  rssi: number;
  up: string;
  fw: string;
  ssid: string;
  /** The associated WiFi access point's MAC (BSSID), reported by the gateway. */
  bssid?: string;
  /**
   * The gateway's own WiFi (STA) MAC — its uplink identity, distinct from the
   * BLE MACs locks advertise. Self-reported in the `/jobs` telemetry block;
   * absent until a gateway first reports it.
   */
  mac?: string;
  /**
   * The gateway's build target (`FW_BOARD`, e.g. "esp32-wroom"), self-reported in
   * telemetry. Scopes the OTA firmware catalog: the version dropdown only offers
   * images published for this board. Absent until the gateway first polls.
   */
  board?: string;
  /**
   * The firmware version this gateway is PINNED to (admin-selected in the UI).
   * The gateway converges to it on its next OTA check — upgrade or rollback.
   * Absent means unpinned: no OTA is pushed, it keeps whatever `fw` it runs.
   */
  fwTarget?: string;
  /**
   * The last version this gateway flashed but could not confirm (crash / hang /
   * never reached the API): the bootloader rolled it back and the pin was cleared.
   */
  fwFailed?: { version: string; at: Timestamp };
  /**
   * Per-device settings edited in the portal and pulled by the gateway via
   * GET /gateway-config. Absent keys keep the firmware's flashed default.
   */
  settings?: GatewaySettings;
  /** Gateway ops queued for delivery on the next /jobs poll (see GatewayOpAction). */
  pendingOps?: GatewayOpAction[];
  /** Self-reported: the static address the uplink is pinned to ('' = DHCP). */
  staticIp?: string;
  /**
   * Heartbeat written by the `/jobs` endpoint each time the gateway polls.
   * Online status is derived from this (see the data store), not stored — a
   * gateway that stops reporting falls offline on its own. Absent on seeded
   * gateways, which keep their hardcoded `status`.
   *
   * `ip`, `ssid`, `bssid`, `rssi`, `fw` and `up` are likewise refreshed from the
   * gateway's self-reported WiFi telemetry on each poll (seed values until then).
   */
  lastSeen?: Timestamp;
}

export interface Lock {
  id: string;
  name: string;
  zone: string;
  gateway: string;
  codes: number;
  cards: number;
  apps: number;
  battery: number;
  /** When `battery` was last sampled (written by the read_battery report path). */
  batteryAt?: FsTimestamp;
  /**
   * Capped, oldest-first log of battery samples, appended every time a battery
   * read reports. Feeds the discharge-trend / estimated-life prediction (see
   * `@/utils/battery`). Absent on seed/demo locks that have never been read.
   */
  batteryHistory?: BatteryReading[];
  /**
   * Card numbers last read off the lock (written by the list_ic_cards report
   * path). `icCardsAt` is when that read landed. Absent until requested at
   * least once.
   */
  icCards?: string[];
  icCardsAt?: FsTimestamp;
  /**
   * Pin codes last read off the lock (written by the list_passcodes report
   * path). `type` is the on-lock KeyboardPwdType (1 permanent, 2 count,
   * 3 period, 4 cyclic). `pinCodesAt` is when that read landed. Absent until
   * requested at least once.
   */
  pinCodes?: PinCodeEntry[];
  pinCodesAt?: FsTimestamp;
  /**
   * What the LOCK reported holding on the last read_passage_mode op — the
   * diagnostic counterpart to settings.passageWindows (what we last PUSHED).
   * `raw` is the response body verbatim, since the record envelope is inferred
   * rather than verified. Times are minutes of day.
   */
  passageActual?: {
    raw: string;
    windows: Array<{ type: number; days: number; month: number; start: number; end: number }>;
    at?: FsTimestamp;
  };
  /** When the last access-log pull landed and how many records it brought (see functions/src/accesslogs.ts). */
  accessLogsAt?: FsTimestamp;
  accessLogsLastCount?: number;
  status: LockStatus;
  mac: string;
  /**
   * The lock's BLE-advertised local name (e.g. "B35_adwada"), captured by the
   * gateway scan. iOS never exposes a peer's MAC — only this name — so it's how a
   * phone sighting is matched back to a known lock (see NearbyLocksPage).
   */
  bleName?: string;
  fw: string;
  rssi: number;
  /**
   * Adoption state. A lock discovered from a BLE sighting lands with `adopted:
   * false` and no admin credentials; once a gateway becomes its admin and the
   * backend stores the credentials, it flips to `true`. Locks predating adoption
   * have no field (treated as adopted). `adoptRequested` is the UI's request marker.
   */
  adopted?: boolean;
  /** Soft-deleted (see softDeleteLock): hidden until the lock is adopted again. */
  deletedAt?: FsTimestamp | null;
  /**
   * A static lock is a coded padlock or similar with no electronics: no MAC, no
   * gateway, no on-lock provisioning. Codes assigned to it are recorded on the
   * access-code doc (and broadcast — Slack, /codes) but never pushed anywhere;
   * the admin sets the combination by hand. See services/locks.ts createStaticLock.
   */
  static?: boolean;
  /**
   * SDK-form feature bitmask (hex), mirrored from adoption or a capability refresh by
   * functions/src/api.ts. Absent on locks adopted before it was recorded.
   */
  featureValue?: string;
  featuresAt?: FsTimestamp;
  /** Advert flag on unadopted locks: false = already has an admin (paired elsewhere), hidden from the adopt list. */
  settingMode?: boolean;
  discoveredAt?: FsTimestamp;
  adoptRequested?: FsTimestamp;
  /** Control-plane intent, written by admins (see Cloud Functions reconciler). */
  desired?: DesiredState;
  /**
   * Last-confirmed lock behaviour toggles, mirrored from the lock by the
   * `set_*` gateway ops as they report success (see functions/src/settings.ts).
   * Absent until a setting has been applied at least once.
   */
  settings?: LockSettings;
  meta?: { name?: string; model?: string; installedAt?: FsTimestamp };
}

/** Lock behaviour toggles (mirror of the functions `LockSettings`). */
export interface LockSettings {
  autoLockSeconds?: number; // 0 = auto-lock disabled
  passageMode?: boolean; // keep-unlocked schedule active (any window at all)
  passageWindows?: string; // the applied passage spec, "0" or "7f:0600-1100;…"
  soundVolume?: number; // 0 = muted, 1–5 = level
  privacyLock?: boolean; // privacy lock engaged
  resetButton?: boolean; // physical reset button enabled
  passageAutoUnlock?: boolean; // lock unlocks ITSELF at each passage window's start
  lampSeconds?: number; // keypad backlight on-duration
  sensitivity?: number; // touch-keypad sensitivity level (firmware-specific range)
  params?: Record<string, string>; // PARAMETER_MANAGE writes, keyed by decimal param id
  updatedAt?: FsTimestamp;
}

/** One sampled battery level at a point in time (see `Lock.batteryHistory`). */
export interface BatteryReading {
  at: FsTimestamp;
  level: number;
}

/** One pin code read off a lock by a list_passcodes op (see `Lock.pinCodes`). */
export interface PinCodeEntry {
  code: string;
  type: number; // on-lock KeyboardPwdType: 1 permanent, 2 count, 3 period, 4 cyclic
}

// ------------------------------------------------------------------
// Reconciliation model — mirrors the Cloud Functions data model.
// `locks/{id}.desired` is intent; `lockState/{id}` is operational state
// (actual creds on the lock, the current job, reachability, alerts).
// ------------------------------------------------------------------

/** Loosely-typed Firestore Timestamp (we only ever call `.toDate()`). */
export interface FsTimestamp {
  toDate: () => Date;
  seconds: number;
  nanoseconds: number;
}

export type CredType = 'passcode' | 'ic_card' | 'fingerprint';
export type JobStatus = 'pending' | 'done' | 'parked';
export type OpState = 'pending' | 'done' | 'parked';
export type AlertState = 'ok' | 'unreachable';

/**
 * Weekly recurrence on a credential (TTLock cyclic, type 4). Only IC cards can
 * carry one — the BLE protocol has no cyclic add for keyboard passcodes (the
 * SDK's COMM_LOOP_CMD covers cards/fingerprints/fobs only; TTLock's "cyclic
 * pins" are server-generated codes we can't mint). `days` are TTLock weekday
 * numbers 1 (Mon) … 7 (Sun); times are minutes from midnight, lock-local.
 */
export interface CredCycle {
  days: number[];
  start: number;
  end: number;
}

interface CredentialBase {
  validFrom?: FsTimestamp | null;
  validTo?: FsTimestamp | null;
  /** Weekly recurrence (cards only) — see CredCycle. */
  cycle?: CredCycle | null;
  present: boolean;
}
/** Passcode/fingerprint values are strings (leading zeros matter); a card is a plain integer. */
export type DesiredCredential =
  | (CredentialBase & { type: 'passcode' | 'fingerprint'; value: string })
  | (CredentialBase & { type: 'ic_card'; value: number });

export interface DesiredState {
  generation: number;
  credentials: Record<string, DesiredCredential>;
}

export interface ActualCredential {
  status: 'active' | 'absent';
  type?: CredType;
  value?: string | number; // value confirmed on the lock (deletes target it, not an id)
  /** The window baked into the lock at ensure time (absent on older entries). */
  validFrom?: FsTimestamp | null;
  validTo?: FsTimestamp | null;
  ttlockId: string | null; // the lock's MAC — which physical lock confirmed this credential
  confirmedBy: string;
  confirmedAt: FsTimestamp;
}

export interface LockJobOp {
  opId: string;
  credId: string;
  action: string;
  state: OpState;
  attempts: number;
  lastError: string | null;
  ttlockId: string | null; // the lock's MAC (informational)
  payload: { value?: string | number } | null;
  // Set when an admin manually cancels the op from the lock detail view: the op
  // is forced to `parked` and the failure is reported to whatever created it.
  cancelled?: boolean;
  cancelledBy?: string | null;
  cancelledAt?: FsTimestamp | null;
}

export interface LockState {
  id: string;
  lockId: string;
  lastSeen?: FsTimestamp | null;
  candidates?: string[];
  sightings?: Record<string, { rssi: number; at: FsTimestamp }>;
  actual?: { credentials?: Record<string, ActualCredential> };
  status?: JobStatus;
  availableAt?: FsTimestamp;
  lockedBy?: string | null;
  attempt?: number;
  ops?: LockJobOp[];
  alertState?: AlertState;
  alertSeverity?: string;
}

export interface Booking {
  id: string;
  name: string;
  org: string;
  host: string;
  dates: string;
  /** Access-window bounds as `datetime-local` strings (YYYY-MM-DDTHH:mm). */
  start?: string;
  end?: string;
  zones: string[];
  users: number;
  status: BookingStatus;
}

export interface User {
  id: string;
  name: string;
  email: string;
  role: string;
  booking: string;
  bId: string | null;
  code: string;
  card: string;
  cardOk: boolean;
  app: string;
  appDevice: string;
  window: string;
  type: UserType;
  /**
   * Zone ids this user has been granted access to. Persisted so credential
   * provisioning (see services/provisioning.ts) resolves the same set of locks
   * on every reconcile, instead of re-deriving it from the booking each time
   * (which would drift if an admin overrode the zones at creation). Absent on
   * seeded users — provisioning falls back to the booking's zones for guests.
   */
  zoneIds?: string[];
}

export interface Admin {
  /** Firestore doc id — the Firebase Auth uid for accounts created via setup. */
  id?: string;
  name: string;
  email: string;
  role: string;
  /**
   * Control-plane access flags, read by the Firestore security rules (see
   * firestore.rules `isAdmin()`). Every administrator carries `admin: true`;
   * the Owner additionally carries `superadmin: true`. Kept in sync with `role`
   * by services/admins.ts. Legacy docs without flags are still honoured via
   * `role` in the rules.
   */
  admin?: boolean;
  superadmin?: boolean;
  /** The tenant this administrator belongs to (orgs/{orgId}); global docs are bound to exactly one. */
  orgId?: string;
  /** Platform operator — may switch into any org. Console-set only; rules reject client writes. */
  platformAdmin?: boolean;
  last: string;
  mfa: boolean;
  /**
   * The admin's master passcode, provisioned onto every lock when the account
   * is created (see services/provisioning.ts). Stored so it can be displayed
   * and re-provisioned. Absent on seeded admins, who carry no lock credential.
   */
  code?: string;
}

/**
 * A standalone access code created directly on a chosen set of locks — no user
 * or booking behind it (e.g. one pin per month handed to a cleaning crew).
 * Parallel to booking-driven credentials: both funnel into `locks/{id}.desired`
 * via services/provisioning.ts and are reconciled the same way.
 */
/**
 * A named, reusable access schedule ("Business Hours", "Permanent") assigned to
 * standalone codes/cards — and, later, to people's access credentials. Maps onto
 * the TTLock credential categories (see accessHoursCategory):
 *   - weekly hours set            → cyclic (type 4), with optional date bounds
 *   - date bounds only            → period (type 3)
 *   - neither                     → permanent (type 1)
 * Credentials reference a schedule by id; editing one re-issues every credential
 * that uses it (see services/access-hours.ts).
 */
export interface AccessHours {
  id: string;
  /** Display label, e.g. "Business Hours". */
  name: string;
  /** Weekly hours: TTLock weekday numbers 1 (Mon) … 7 (Sun). Empty/absent = every day, all day. */
  days?: number[] | null;
  /** Daily window as "HH:MM" (only meaningful with `days`). */
  dayStart?: string | null;
  dayEnd?: string | null;
  /** Active-from / active-until bounds as datetime-local strings; absent = open-ended. */
  start?: string | null;
  end?: string | null;
  /** Firestore creation time — ordering for the manage list. */
  createdAt?: FsTimestamp;
}

/**
 * A named keep-unlocked window ("Morning", "Afternoon") applied to a set of locks.
 * NOT a credential: the lock itself stores a LIST of passage windows in firmware
 * (CONFIGURE_PASSAGE_MODE op ADD appends one, CLEAR wipes the lot) and enforces
 * them off its own RTC with no gateway in the loop. So several schedules can
 * target the same lock — 06:00–11:00 plus 13:00–20:00 is simply two windows.
 *
 * There's no `desired`/reconciler path for this: it's a lock SETTING, so a change
 * recomputes the full window set for every affected lock and pushes it as one
 * `set_passage_mode` op (see services/passage.ts).
 */
export interface PassageSchedule {
  id: string;
  /** Display label, e.g. "Morning open". */
  name: string;
  /** TTLock weekday numbers 1 (Mon) … 7 (Sun). Empty/absent = every day. */
  days?: number[] | null;
  /** Daily keep-unlocked window as "HH:MM". */
  start: string;
  end: string;
  /** Locks this window is applied to. */
  lockIds: string[];
  createdAt?: FsTimestamp;
}

/**
 * Weekday bitmask for a passage window: bit 0 = Monday … bit 6 = Sunday, 0x7f =
 * every day. This is OUR wire format to the gateway only — the lock holds one
 * record per weekday, and the gateway expands the mask into one ADD per set bit
 * (gateway/src/ttlock/commands.cpp passageDays).
 */
export function passageDayMask(days?: number[] | null): number {
  if (!days?.length) return 0x7f;
  return days.reduce((m, d) => m | (1 << (d - 1)), 0);
}

/**
 * Encode every window a lock should hold into one `set_passage_mode` op value:
 * "7f:0600-1100;7f:1300-2000", or "0" for none (passage off). The gateway clears
 * and re-adds the whole set, so this value IS the lock's complete passage config,
 * never a delta — which is what makes "recompute from all schedules" safe.
 */
export function passageValue(schedules: PassageSchedule[]): string {
  const hhmm = (t: string) => t.replace(':', '');
  const windows = schedules.map(
    (s) => `${passageDayMask(s.days).toString(16).padStart(2, '0')}:${hhmm(s.start)}-${hhmm(s.end)}`,
  );
  return windows.length ? windows.join(';') : '0';
}

/** TTLock feature bits (FeatureValue.java) that gate UI we'd otherwise offer blindly. */
export const LOCK_FEATURE = {
  LOCKOUT: 93,
  PASSAGE_MODE: 22,
  /** The lock unlocks itself at a passage window's start (PASSAGE_MODE_AUTO_UNLOCK_SETTING). */
  PASSAGE_AUTO_UNLOCK: 46,
} as const;

/**
 * Does the lock advertise feature `bit`? `unknown` is the answer for a lock whose
 * feature value was never recorded — pass true for things worth offering blind,
 * false for optional extras the lock may silently ignore.
 */
export function lockSupports(lock: Pick<Lock, 'featureValue'>, bit: number, unknown = false): boolean {
  if (!lock.featureValue) return unknown;
  return (BigInt('0x' + lock.featureValue) >> BigInt(bit)) & 1n ? true : false;
}

export type AccessHoursCategory = 'permanent' | 'period' | 'cyclic';

/** Which TTLock credential category a schedule lands in. */
export function accessHoursCategory(h: Pick<AccessHours, 'days' | 'start' | 'end'>): AccessHoursCategory {
  if (h.days?.length) return 'cyclic';
  if (h.start || h.end) return 'period';
  return 'permanent';
}

/** A schedule's weekly recurrence as the credential model wants it, or null. */
export function accessHoursCycle(
  h: Pick<AccessHours, 'days' | 'dayStart' | 'dayEnd'>,
): CredCycle | null {
  if (!h.days?.length) return null;
  const minutes = (t: string | null | undefined, fallback: number) => {
    const m = /^(\d{2}):(\d{2})$/.exec(t ?? '');
    return m ? Number(m[1]) * 60 + Number(m[2]) : fallback;
  };
  return {
    days: [...h.days].sort((a, b) => a - b),
    start: minutes(h.dayStart, 0),
    end: minutes(h.dayEnd, 23 * 60 + 59),
  };
}

export interface AccessCode {
  id: string;
  /** Display label, e.g. "July 2026" or "Contractor — Loading Dock". */
  name: string;
  /** The numeric pin (4–9 digits; string because leading zeros matter). */
  code: string;
  /** Validity bounds as `datetime-local` strings (like Booking.start/end); absent = open-ended. */
  start?: string | null;
  end?: string | null;
  /**
   * Named schedule this code follows (accessHours/{id}). When set, the
   * schedule's bounds replace start/end at provision time. Weekly-hours
   * schedules are cards-only (see CredCycle) — the UI blocks them here.
   */
  accessHoursId?: string | null;
  /** The locks this code is applied to. */
  lockIds: string[];
  /**
   * Zones this code follows (see LockPicker). Locks added to one of these zones
   * later inherit the code and are unioned into `lockIds`; locks removed from
   * one lose it. Absent/empty = a fixed lock set the admin picked by hand.
   */
  zoneIds?: string[];
  /**
   * Revision counter, embedded in the on-lock credId. The reconciler only
   * diffs credential *presence*, so editing the pin value or window re-issues
   * the credential under a fresh credId (revoke old rev, ensure new) — bumping
   * this is what makes the change reach the lock.
   */
  rev: number;
  /** Firestore creation time — tiebreak ordering for codes without a window. */
  createdAt?: FsTimestamp;
}

/**
 * A standalone RFID card granted directly on a chosen set of locks — the card
 * twin of AccessCode (same lifecycle: provisioned via services/provisioning.ts,
 * re-issued under a bumped rev when the UID or window changes).
 */
export interface AccessCard {
  id: string;
  /** Shared label for finding and revoking an imported batch. */
  tag?: string;
  /** Display label, e.g. "Cleaner card 1". */
  name: string;
  /** MIFARE Classic 1K UID — 4 bytes, stored as the integer the lock wants. */
  uid: number;
  /** Validity bounds as `datetime-local` strings; absent = open-ended. */
  start?: string | null;
  end?: string | null;
  /** Named schedule this card follows (accessHours/{id}) — see AccessCode.accessHoursId. */
  accessHoursId?: string | null;
  /** The locks this card is applied to. */
  lockIds: string[];
  /** Zones this card follows — see AccessCode.zoneIds. */
  zoneIds?: string[];
  /** Revision counter, embedded in the on-lock credId (see AccessCode.rev). */
  rev: number;
  /** Firestore creation time — tiebreak ordering for cards without a window. */
  createdAt?: FsTimestamp;
}

/**
 * A fingerprint enrolled AT one lock via the mobile app (see EnrollAtLockDialog).
 * Unlike codes/cards, the credential template physically lives in that lock's
 * reader and cannot be copied to other locks — so a fingerprint is bound to a
 * single lockId, and `value` is the lock-assigned fingerprint number used to
 * verify (ensure) and delete (remove) it. Create + delete only; no editing —
 * changing anything means re-enrolling at the lock.
 */
export interface Fingerprint {
  id: string;
  /** Display label, e.g. "Cleaner — Sam, right thumb". */
  name: string;
  /** The lock-assigned fingerprint number (string — 6-byte value). */
  value: string;
  /** The one lock this fingerprint is enrolled on. */
  lockId: string;
  /** Validity bounds as `datetime-local` strings; absent = open-ended. */
  start?: string | null;
  end?: string | null;
  /** Revision counter, embedded in the on-lock credId (see AccessCode.rev). */
  rev: number;
  createdAt?: FsTimestamp;
}

export interface ApiKey {
  id: string;
  name: string;
  /** The full secret token. Shown once in the clear at creation, masked thereafter. */
  key: string;
  /** Short non-secret prefix (e.g. "kpr_a1b2c3d") used to identify the key in the list. */
  prefix: string;
  /** Display string for when the key was minted (e.g. "Just now"). */
  created: string;
  /** Firestore creation time — drives newest-first ordering in the list. */
  createdAt?: FsTimestamp;
}

/** How a WiFi network filters access points by BSSID (AP MAC). */
export type WifiBssidMode = 'all' | 'allow' | 'block';

/** An access point referenced by a network's allow/block list. */
export interface WifiBssid {
  /** Canonical AP MAC `AA:BB:CC:DD:EE:FF`. */
  mac: string;
  /** Optional human label (e.g. "Loading dock AP"). */
  label?: string;
}

/**
 * A WiFi network gateways may join, served by the `/wifi` endpoint. The password
 * is stored in the clear — gateways need it to associate, and these are operator-
 * managed shared-infrastructure credentials, not user secrets.
 *
 * BSSID filtering is per-network: two networks may share an SSID but use
 * different passwords on different APs, so each carries its own list. `bssidMode`
 * selects how `bssids` is applied:
 *  - `all`   — join any AP advertising this SSID (default; `bssids` ignored)
 *  - `allow` — only join APs whose BSSID is listed (whitelist)
 *  - `block` — join any AP except those listed (blacklist)
 */
export interface WifiNetwork {
  id: string;
  ssid: string;
  password: string;
  bssidMode?: WifiBssidMode;
  bssids?: WifiBssid[];
  /** Firestore creation time — drives newest-first ordering in the list. */
  createdAt?: FsTimestamp;
}

export interface Activity {
  dot: string;
  text: string;
  time: string;
}

export interface LogEntry {
  id: number | string;
  /** Set on real records pulled off a lock (see functions/src/accesslogs.ts); the store derives `ago`/`when` from it. */
  at?: FsTimestamp;
  ago: number; // hours ago — drives the time-range filter
  when: string;
  user: string;
  lock: string;
  zone: string;
  action: string;
  method: LogMethod;
  result: LogResult;
}

export const LOCK_LIMIT = 200;

export const spareCards: string[] = ['00:00:00:01', '00:00:00:02', '00:00:00:03'];

export interface SyncConfig {
  lastPull: string;
  nextPull: string;
  frequency: string;
  records: string;
  added: number;
  updated: number;
  status: string;
  key: string;
  endpoint: string;
}

export const sync: SyncConfig = {
  lastPull: '21 Jun 2026, 14:32 BST',
  nextPull: 'in 28 min',
  frequency: 'Every 30 minutes',
  records: '342 users · 5 bookings',
  added: 7,
  updated: 12,
  status: 'Connected',
  key: '',
  endpoint: 'https://api.example.invalid/v2',
};

/**
 * Fleet-wide gateway loop-timing knobs, served to every gateway via
 * GET /gateway-config (see functions/src/api.ts) and applied without a re-flash.
 * Defaults mirror the firmware's own config.h fallbacks.
 */
export interface GatewayConfig {
  pollIntervalMs: number;
  /** Log BLE command and response metadata for diagnostics. */
  bleTxLog: boolean;
  /**
   * Max ops handed to a gateway per lock per claim. Enforced server-side when
   * `/jobs` leases a job, so a big backlog goes out as capped batches across
   * successive polls instead of one marathon BLE session.
   */
  opsPerJob: number;
  /**
   * Claim floor in dBm. A gateway is handed a lock's queued ops only when its
   * latest sighting of that lock is at or above this (less negative = stronger).
   * Weaker sightings are still recorded and listed, just never claimed.
   * Enforced server-side in `/jobs`; the firmware never sees it.
   */
  claimRssiFloor: number;
}

export const gatewayConfig: GatewayConfig = {
  pollIntervalMs: 15000,
  bleTxLog: false,
  opsPerJob: 10,
  claimRssiFloor: -90,
};

/**
 * One published OTA firmware image — a row in the `firmware` catalog collection
 * (doc id `${board}__${version}`), written by gateway/publish-firmware.sh. The
 * gateway-detail version dropdown lists these (filtered to a gateway's board);
 * picking one writes `gateways/{id}.fwTarget`. The gateway downloads + flashes via
 * GET /firmware (see functions/src/firmware.ts). Not seeded — real rows appear only
 * as images are published.
 */
export interface FirmwareImage {
  id: string;
  /** Which hardware the image is for; absent on gateway images published before card readers existed. */
  product?: 'gateway' | 'cardreader';
  board: string;
  version: string;
  /** Cloud Storage object path, e.g. "firmware/esp32-wroom/gw-1.1.0.bin". */
  object: string;
  /** Lowercase-hex MD5 the ESP32 verifies after flashing. */
  md5: string;
  /** Image size in bytes. */
  size: number;
  /** Full factory image (bootloader + partitions + app @0x0) for USB flashing; absent on older publishes. */
  factoryObject?: string;
  createdAt?: Timestamp;
  /** Optional human note shown beside the version (e.g. "battery-fix"). */
  notes?: string;
}

// Live data lives in the Firestore-backed store (src/stores/data.ts).
