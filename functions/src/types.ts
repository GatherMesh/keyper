import { Timestamp } from 'firebase-admin/firestore';

// ─────────────────────────────────────────────────────────────────────────────
// Credential / intent (lives on locks/{lockId}.desired)
// ─────────────────────────────────────────────────────────────────────────────
export type CredType = 'passcode' | 'ic_card' | 'fingerprint';

/**
 * Weekly recurrence on a credential (TTLock cyclic, type 4) — cards only; the
 * BLE protocol has no cyclic add for keyboard passcodes. `days` are TTLock
 * weekday numbers 1 (Mon) … 7 (Sun); times are minutes from midnight, lock-local.
 */
export interface CredCycle {
  days: number[];
  start: number;
  end: number;
}

interface CredentialBase {
  validFrom?: Timestamp | null;
  validTo?: Timestamp | null;
  /** Weekly recurrence (cards only) — see CredCycle. */
  cycle?: CredCycle | null;
  present: boolean;
}
/** Passcode/fingerprint values are strings (leading zeros matter); an RFID card is a plain integer. */
export type DesiredCredential =
  | (CredentialBase & { type: 'passcode' | 'fingerprint'; value: string })
  | (CredentialBase & { type: 'ic_card'; value: number });

export interface DesiredState {
  generation: number;
  credentials: Record<string, DesiredCredential>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Actual / reported state (lives on lockState/{lockId}.actual)
// ─────────────────────────────────────────────────────────────────────────────
export type CredStatus = 'active' | 'absent';

export interface ActualCredential {
  status: CredStatus;
  type?: CredType; // remembered so a revoked/orphan cred knows which remove_* to emit
  value?: string | number; // the value confirmed on the lock — TTLock deletes by value (the
  // code/card number), not by id, so a later remove must carry it (incl. for orphans).
  // The validity window BAKED INTO the lock when the ensure ran (a later desired
  // edit doesn't move it). A passcode whose on-lock validTo has lapsed is dead on
  // the device — the reconciler forgets it instead of emitting a remove op (see
  // computeOps). Absent on entries confirmed before this field existed.
  validFrom?: Timestamp | null;
  validTo?: Timestamp | null;
  ttlockId: string | null; // the lock's MAC — which physical lock confirmed this credential
  confirmedBy: string;
  confirmedAt: Timestamp;
}

// ─────────────────────────────────────────────────────────────────────────────
// Job ops (materialised diff, lives inline on lockState/{lockId}.ops)
// ─────────────────────────────────────────────────────────────────────────────
export type OpAction =
  | 'ensure_passcode'
  | 'remove_passcode'
  | 'ensure_card'
  | 'remove_card'
  | 'ensure_fingerprint'
  | 'remove_fingerprint'
  // Adoption: the gateway runs the TTLock initialise / become-admin flow and
  // reports back the lock's admin credentials (no credential diff involved).
  | 'adopt'
  // Remote unlock: a one-shot "open the door now" command. Like adopt it carries
  // no credential and touches neither desired nor actual — the gateway runs the
  // TTLock unlock op and reports success/failure (see unlock.ts).
  | 'unlock'
  // Read battery: a one-shot "report the battery level" command. Carries no
  // credential; the gateway samples the lock's battery and reports a percentage,
  // which /jobs/report writes onto locks/{mac}.battery (see battery.ts).
  | 'read_battery'
  | 'read_features'
  // Lock-setting writes: one-shot "apply this behaviour toggle" commands. Each
  // carries the desired value in payload.value and touches neither desired nor
  // actual credential state; on success /jobs/report mirrors the applied value
  // onto locks/{mac}.settings (see settings.ts).
  //   set_auto_lock    — payload.value = auto-lock seconds ("0" disables)
  //   set_passage_mode — payload.value = the lock's COMPLETE passage window set,
  //                      "7f:0600-1100;7f:1300-2000" (mask:HHMM-HHMM, ;-separated);
  //                      "0" clears passage mode, "1" is legacy all-day/every-day
  //   set_sound        — payload.value = volume "0".."5" ("0" mutes)
  //   set_switch       — payload.value = 2 chars [privacyLock][resetButton], '1'/'0'
  //   set_lamp         — payload.value = keypad backlight on-duration, seconds
  //   set_sensitivity  — payload.value = touch-keypad sensitivity level "0".."255"
  //   set_param        — payload.value = PARAMETER_MANAGE write, "id:b0[,b1…]"
  //                      decimal (e.g. "4:25" = BLE advertising interval 2.5s)
  | 'set_auto_lock'
  | 'set_passage_mode'
  | 'set_sound'
  | 'set_switch'
  | 'set_lamp'
  | 'set_sensitivity'
  | 'set_param'
  // List IC cards: a one-shot "read back every card number on the lock" command.
  // Carries no credential; the gateway paginates the lock's IC-card list and
  // reports it, which /jobs/report writes onto locks/{mac}.icCards (see cards.ts).
  | 'list_ic_cards'
  // List passcodes: the pin-code twin of list_ic_cards. The gateway paginates the
  // lock's valid-passcode list (GET_VALID_KEYBOARD_PASSWORD) and reports each
  // code + its on-lock type, which /jobs/report writes onto locks/{mac}.pinCodes
  // (see passcodes.ts).
  | 'list_passcodes'
  // Clear credentials: a one-shot "wipe every passcode and IC card off the lock"
  // command (the TTLock clear-all ops). Carries no credential; on success
  // /jobs/report empties actual.credentials, and the post-report reconcile
  // re-emits ensure ops for everything still desired (see clear.ts).
  | 'clear_credentials'
  // Read access logs: a one-shot "hand over every operation record since the
  // last pull" command (GET_OPERATE_LOG with the lock-side cursor). Carries no
  // credential; /jobs/report writes the records into logs/ (see accesslogs.ts).
  | 'read_access_logs'
  // Read passage mode: a one-shot diagnostic read of the passage windows the LOCK
  // actually holds (CONFIGURE_PASSAGE_MODE op 1), as opposed to the set we last
  // pushed. Carries no credential; /jobs/report writes the decoded windows and the
  // raw response hex onto locks/{mac}.passageActual (see passageread.ts).
  | 'read_passage_mode';

/** The op id / credId carried by a self-contained adopt job (no credential behind it). */
export const ADOPT_OP_ID = 'adopt';
export const ADOPT_CRED_ID = '__adopt__';

/** The op id / credId carried by a self-contained unlock job (no credential behind it). */
export const UNLOCK_OP_ID = 'unlock';
export const UNLOCK_CRED_ID = '__unlock__';

/** The op id / credId carried by a self-contained read-battery job (no credential behind it). */
export const READ_BATTERY_OP_ID = 'read_battery';
export const READ_BATTERY_CRED_ID = '__battery__';

/** The op id / credId carried by a self-contained list-ic-cards job (no credential behind it). */
export const LIST_IC_CARDS_OP_ID = 'list_ic_cards';
export const LIST_IC_CARDS_CRED_ID = '__ic_cards__';

/** The op id / credId carried by a self-contained list-passcodes job (no credential behind it). */
export const LIST_PASSCODES_OP_ID = 'list_passcodes';
export const LIST_PASSCODES_CRED_ID = '__passcodes__';

/** The op id / credId carried by a self-contained clear-credentials job (no credential behind it). */
export const CLEAR_CREDENTIALS_OP_ID = 'clear_credentials';
export const CLEAR_CREDENTIALS_CRED_ID = '__clear_credentials__';

/** The op id / credId carried by a self-contained read-access-logs job (no credential behind it). */
export const READ_ACCESS_LOGS_OP_ID = 'read_access_logs';
export const READ_ACCESS_LOGS_CRED_ID = '__access_logs__';

/** The op id / credId carried by a self-contained read-passage-mode job (no credential behind it). */
export const READ_PASSAGE_MODE_OP_ID = 'read_passage_mode';
export const READ_PASSAGE_MODE_CRED_ID = '__passage_mode__';

/** The shared credId for self-contained lock-setting ops (no credential behind them). */
export const SETTINGS_CRED_ID = '__settings__';

/** The lock-setting actions, in one place (used by the trigger + report path). */
export const SETTING_ACTIONS = [
  'set_auto_lock',
  'set_passage_mode',
  'set_sound',
  'set_switch',
  'set_lamp',
  'set_sensitivity',
  'set_param',
] as const;
export type SettingAction = (typeof SETTING_ACTIONS)[number];

/**
 * The lock behaviour toggles, mirrored onto locks/{mac}.settings once a
 * `set_*` op reports success. UI source of truth for the last-confirmed state.
 */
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
  updatedAt?: Timestamp;
}

export function isAdopt(action: OpAction): boolean {
  return action === 'adopt';
}

export function isSetting(action: OpAction): action is SettingAction {
  return (SETTING_ACTIONS as readonly string[]).includes(action);
}

export function isUnlock(action: OpAction): boolean {
  return action === 'unlock';
}

export function isReadBattery(action: OpAction): boolean {
  return action === 'read_battery';
}

export function isListICCards(action: OpAction): boolean {
  return action === 'list_ic_cards';
}

export function isListPasscodes(action: OpAction): boolean {
  return action === 'list_passcodes';
}

export function isReadPassageMode(action: OpAction): boolean {
  return action === 'read_passage_mode';
}

export function isClearCredentials(action: OpAction): boolean {
  return action === 'clear_credentials';
}

export function isReadAccessLogs(action: OpAction): boolean {
  return action === 'read_access_logs';
}

/**
 * One-shot ops are device actions (unlock, battery read) that aren't derived from
 * the credential diff. The reconciler preserves any that are still pending so a
 * re-diff/sweep doesn't drop them (see reconcile.ts).
 */
export function isOneShot(action: OpAction): boolean {
  return (
    isUnlock(action) ||
    isReadBattery(action) ||
    action === 'read_features' ||
    isListICCards(action) ||
    isListPasscodes(action) ||
    isClearCredentials(action) ||
    isReadAccessLogs(action) ||
    isReadPassageMode(action) ||
    isSetting(action)
  );
}

export type OpState = 'pending' | 'done' | 'parked';

export interface OpPayload {
  value?: string | number; // string for passcode/fingerprint, integer for ic_card
  validFrom?: Timestamp | null;
  validTo?: Timestamp | null;
  /** Weekly recurrence for ensure_card (TTLock cyclic) — the gateway writes it after the add. */
  cycle?: CredCycle | null;
}

export interface Op {
  opId: string; // stable; idempotency key
  payload: OpPayload | null; // carries `value` for BOTH ensure_* and remove_* (deletes by value)
  credId: string;
  action: OpAction;
  ttlockId: string | null; // the lock's MAC (informational); deletes target payload.value
  state: OpState;
  attempts: number; // per-op, for parking poison ops
  lastError: string | null;
  result: { ttlockId?: string; [k: string]: unknown } | null;
  // Set when an admin manually cancels a stuck op (see cancel.ts). The op is
  // forced to `parked`, its originating intent is revoked, and the failure is
  // reported back to whatever created it. These flags distinguish an admin
  // cancellation from an organic poison-op park in the UI and audit log.
  cancelled?: boolean;
  cancelledBy?: string | null;
  cancelledAt?: Timestamp | null;
  // Stamped when the op parks (poison / status-0). A park is a COOLDOWN, not a
  // grave: once it's older than CONFIG.PARK_RETRY the reconciler stops suppressing
  // the regenerated twin, so the op retries with a fresh attempt budget. Cancelled
  // parks (above) never expire — an admin said stop, and only an intent change or
  // another admin action may restart those.
  parkedAt?: Timestamp | null;
}

/**
 * Ops aimed at the GATEWAY itself (not a lock). The admin UI queues them on
 * gateways/{id}.pendingOps; /jobs hands them out in its response (`gatewayOps`)
 * and clears them on delivery — at-most-once, an admin re-clicks if one is lost.
 *   reboot       — restart the gateway now
 *   check_config — re-fetch /gateway-config + /wifi and run the OTA check now,
 *                  instead of waiting for the periodic timers (config/wifi ~5 min,
 *                  firmware ~6 h)
 */
export const GATEWAY_OP_ACTIONS = ['reboot', 'check_config', 'factory_reset', 'server_profile', 'switch_firebase'] as const;
export type GatewayOpAction = (typeof GATEWAY_OP_ACTIONS)[number];

export type JobStatus = 'pending' | 'done' | 'parked';
export type AlertState = 'ok' | 'unreachable';

/**
 * What the LOCK reported holding when a read_passage_mode op last ran — the
 * diagnostic counterpart to settings.passageWindows (what we last PUSHED). `raw`
 * is the response body verbatim: the record envelope is unverified against
 * hardware, so the hex is the ground truth if `windows` looks wrong. Times are
 * minutes of day.
 */
export interface PassageActual {
  raw: string;
  windows: Array<{ type: number; days: number; month: number; start: number; end: number }>;
  at?: Timestamp;
}

/**
 * One sampled battery level at a point in time. Appended to a capped
 * `batteryHistory` array on locks/{mac} every time a read_battery op reports,
 * giving the UI a discharge series to project an estimated remaining life from
 * (see battery.ts `appendReading` and the frontend prediction util).
 */
export interface BatteryReading {
  at: Timestamp;
  level: number; // 0–100
}

export interface LockState {
  lockId: string;
  lastUnlockRequest?: Timestamp;
  lastSeen?: Timestamp | null;
  candidates?: string[];
  sightings?: Record<string, { rssi: number; at: Timestamp }>;
  actual?: { credentials?: Record<string, ActualCredential> };
  status?: JobStatus;
  availableAt?: Timestamp;
  lockedBy?: string | null;
  attempt?: number;
  ops?: Op[];
  alertState?: AlertState;
}

// ─────────────────────────────────────────────────────────────────────────────
// Wire shapes (gateway ⇄ endpoints)
// ─────────────────────────────────────────────────────────────────────────────
export interface SightingIn {
  mac: string; // BLE-advertised MAC — the only lock identifier a gateway knows
  rssi: number;
  name?: string; // BLE-advertised local name, e.g. "B35_adwada". Stored as locks/{mac}.bleName
  // so an iOS phone — which sees the name but never the MAC — can match a known lock.
  seenAt?: string | number; // ISO or epoch ms; defaults to now
  settingMode?: boolean; // advert flag: true = no admin yet (adoptable). Stored on unadopted locks.
}

/**
 * A gateway's self-reported WiFi/device status, sent alongside sightings on
 * `/jobs`. The gateway is the WiFi client, so only it can measure these — they
 * are merged onto `gateways/{id}` so the fleet UI shows live values instead of
 * seed data. All optional: a partial report updates only the fields it carries.
 */
export interface GatewayTelemetryIn {
  meshMode?: GatewaySettings['meshMode'];
  meshChannel?: number;
  meshVia?: string;
  meshFailover?: boolean;
  meshPaths?: { id: string; channel: number; rssi?: number; reachable?: boolean }[];
  serverProfile?: string;
  standaloneBase?: string;
  mqttConnected?: boolean; // subscription acknowledged at the last /jobs call
  rssi?: number; // gateway's own WiFi signal (dBm)
  ssid?: string; // WiFi SSID it is joined to
  bssid?: string; // MAC of the WiFi access point it is joined to
  mac?: string; // gateway's own WiFi (STA) MAC
  ip?: string; // current LAN IP
  fw?: string; // firmware version
  board?: string; // build target (FW_BOARD, e.g. "esp32-wroom") — scopes the OTA catalog
  uptime?: string; // human uptime, e.g. "18d 04h" (stored as `up`)
  heap?: number;
  heapBlock?: number;
  heapMin?: number;
  resetReason?: number;
  name?: string; // display name set on the gateway's captive setup portal (used only while unnamed)
  staticIp?: string; // the static address the gateway is using ('' = DHCP)
  otaFailed?: string; // a version this gateway flashed, failed to confirm, and rolled back from
}

/** Per-device settings on gateways/{id}.settings — admin-edited, pulled via GET /gateway-config. */
export interface GatewaySettings {
  meshMode?: 'wifi' | 'mesh_wifi' | 'mesh_only';
  meshParent?: string;
  meshBackups?: string[];
  staticIp: string; // '' = DHCP; an IPv4 address pins the gateway to it (gateway/mask/DNS from its last DHCP lease)
  staticAfterFirstIp: boolean; // DHCP on the first join of a network, then keep that leased IP as static
  antenna?: 'internal' | 'external'; // RF switch select (boards with ANTENNA_SEL_PIN); absent = flashed default
  bleTxLog?: boolean; // per-gateway override of the fleet-wide BLE frame trace; absent = fleet default
}

export interface OpResultIn {
  opId: string;
  ok: boolean;
  result?: { ttlockId?: string; [k: string]: unknown };
  error?: string;
  // Lock response status byte on failure. 0 (Resp::FAILED) is the lock definitively
  // rejecting the command — the op is parked immediately instead of retried, since
  // replaying the same frame can never succeed. Absent on transport errors
  // (timeout / BLE connect failed), which stay retryable.
  code?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Lock admin credentials (lives ONLY in lockSecrets/{mac} — never client-readable)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The admin secrets a gateway needs to drive one lock: the per-lock AES key plus
 * the admin passcode + unlock key, and the protocol version tuple. Produced by the
 * gateway's TTLock initialise flow on adoption and replayed to it on every job so
 * it no longer needs them baked into firmware.
 */
export interface LockSecret {
  aesKeyHex: string; // 32 hex chars (16 bytes)
  adminPs: number; // u32 admin passcode
  unlockKey: number; // u32 unlock key
  protocolType: number; // version tuple (TTLock V3 ≈ 5/3/1/1/1)
  subVersion: number;
  scene: number;
  groupId: number;
  orgId: number;
  features?: string; // raw SEARCH_DEVICE_FEATURE payload hex: [battery][feature bytes…]
  adoptedBy?: string; // gateway id that performed the adoption
  adoptedAt?: Timestamp;
}

/**
 * The SDK-form feature value (what FeatureValueUtil.isSupportFeature tests bits
 * of) from the raw SEARCH_DEVICE_FEATURE payload the gateway stores: drop the
 * battery byte, then reverse the order of the 4-byte words (DigitUtil
 * .convertToFeatureValue). Mirrored onto locks/{mac}.featureValue on adoption/refresh so
 * the UI can hide toggles a lock doesn't implement. Empty when undecodable.
 */
export function featureValueFrom(features: string | undefined): string {
  if (!features || !/^[0-9a-fA-F]{2}(?:[0-9a-fA-F]{8})+$/.test(features)) return '';
  const bytes = features.slice(2); // skip the battery byte
  const words = bytes.match(/.{8}/g) ?? [];
  return words.reverse().join('').replace(/^0+/, '').toUpperCase() || '0';
}

/** Credentials reported by the gateway in an adopt op result (`result` on /jobs/report). */
export interface AdoptResultIn {
  aesKeyHex?: string;
  adminPs?: number;
  unlockKey?: number;
  protocolType?: number;
  subVersion?: number;
  scene?: number;
  groupId?: number;
  orgId?: number;
  features?: string;
}

/** Helpers to map a credential type to its op actions. */
export function ensureAction(type: CredType): OpAction {
  return type === 'ic_card'
    ? 'ensure_card'
    : type === 'fingerprint'
      ? 'ensure_fingerprint'
      : 'ensure_passcode';
}
export function removeAction(type: CredType): OpAction {
  return type === 'ic_card'
    ? 'remove_card'
    : type === 'fingerprint'
      ? 'remove_fingerprint'
      : 'remove_passcode';
}
export function isRemove(action: OpAction): boolean {
  return action.startsWith('remove_');
}
export function isEnsure(action: OpAction): boolean {
  return action.startsWith('ensure_');
}
export function credTypeFromAction(action: OpAction): CredType {
  return action.includes('card')
    ? 'ic_card'
    : action.includes('fingerprint')
      ? 'fingerprint'
      : 'passcode';
}
