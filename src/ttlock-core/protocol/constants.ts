// @ts-nocheck — vendored from the upstream ttlock-core module. This portable
// TTLock protocol core is type-checked in its source repo; keyper's stricter tsconfig
// (noUncheckedIndexedAccess, exactOptionalPropertyTypes) flags only style issues here.
// Suppressed to keep this a faithful copy that can be re-synced from upstream.

/**
 * TTLock BLE protocol constants, taken from the decompiled SDK (authoritative).
 *  - opcodes: api/Command.java
 *  - UUIDs:   api/BluetoothImpl.java
 */

// ── GATT ──────────────────────────────────────────────────────────────────────
// Locks expose a 16-bit service alias 0x1910 within the standard base UUID.
export const SERVICE_UUID = '00001910-0000-1000-8000-00805f9b34fb';
export const WRITE_UUID = '0000fff2-0000-1000-8000-00805f9b34fb'; // write-without-response
export const NOTIFY_UUID = '0000fff4-0000-1000-8000-00805f9b34fb'; // notify

// 16-bit forms, handy for Web Bluetooth filters / @capacitor-community/bluetooth-le.
export const SERVICE_UUID_SHORT = 0x1910;

// ── Frame ─────────────────────────────────────────────────────────────────────
export const HEADER = [0x7f, 0x5a] as const; // magic
export const APP_COMMAND = 0xaa; // encrypt flag meaning "data is AES-CBC encrypted" (Command.APP_COMMAND = -86)

// ── Crypto ────────────────────────────────────────────────────────────────────
// ASCII "SCIENER" — used as a magic payload/echo in several commands.
export const SCIENER = new Uint8Array([0x53, 0x43, 0x49, 0x45, 0x4e, 0x45, 0x52]);

// ── Command opcodes (Command.java) ────────────────────────────────────────────
export const CommandType = {
  INITIALIZATION: 69, // 0x45
  GET_AES_KEY: 25, // 0x19
  RESPONSE: 84, // 0x54
  ADD_ADMIN: 86, // 0x56
  CHECK_ADMIN: 65, // 0x41
  SET_ADMIN_KEYBOARD_PWD: 83, // 0x53
  CHECK_USER_TIME: 85, // 0x55
  CHECK_RANDOM: 48, // 0x30 — proves admin auth after CHECK_ADMIN ((challenge + unlockKey))
  GET_ALARM_OR_OPERATION_FINISHED: 87, // 0x57
  UNLOCK: 71, // 0x47
  LOCK: 76, // 0x4C  (legacy)
  FUNCTION_LOCK: 88, // 0x58  (the real "lock the door" op on V3)
  TIME_CALIBRATE: 67, // 0x43
  MANAGE_KEYBOARD_PASSWORD: 3, // 0x03
  GET_VALID_KEYBOARD_PASSWORD: 4, // 0x04
  GET_OPERATE_LOG: 37, // 0x25
  INIT_PASSWORDS: 49, // 0x31
  GET_LOCK_TIME: 52, // 0x34
  RESET_LOCK: 82, // 0x52
  SEARCH_DEVICE_FEATURE: 1, // 0x01
  IC_MANAGE: 5, // 0x05
  FR_MANAGE: 6, // 0x06
  AUTO_LOCK_MANAGE: 54, // 0x36
  READ_DEVICE_INFO: -112, // 0x90
  GET_ADMIN_CODE: 101, // 0x65
  AUDIO_MANAGE: 98, // 0x62 — lock sound / volume
  CONFIGURE_PASSAGE_MODE: 102, // 0x66 — keep-unlocked schedule
  SWITCH: 104, // 0x68 — feature switches (privacy lock + reset button, set together)
} as const;
export type CommandType = (typeof CommandType)[keyof typeof CommandType];

// ── Sub-type enums (constant/*.java) ──────────────────────────────────────────
export const KeyboardPwdType = {
  PERMANENT: 1,
  COUNT: 2,
  PERIOD: 3,
  CYCLIC: 4,
} as const;

export const PwdOperateType = {
  CLEAR: 1,
  ADD: 2,
  REMOVE_ONE: 3,
  MODIFY: 5,
  RECOVERY: 6,
} as const;

export const ICOperate = {
  SEARCH: 1,
  ADD: 2,
  DELETE: 3,
  CLEAR: 4,
  MODIFY: 5,
  // Fingerprint list op on FR_MANAGE (constant/ICOperate.java FR_SEARCH — the FR
  // command reuses ADD/DELETE/CLEAR/MODIFY above but lists under 6). keyper addition.
  FR_SEARCH: 6,
} as const;

// Auto-lock manage sub-op (constant/AutoLockOperate.java).
export const AutoLockOperate = {
  SEARCH: 1, // read current auto-lock time
  MODIFY: 2, // set the auto-lock time (seconds; 0 disables auto-lock)
} as const;

// Passage-mode manage sub-op (constant/PassageModeOperate.java).
export const PassageModeOperate = {
  QUERY: 1,
  ADD: 2,
  DELETE: 3,
  CLEAR: 4,
} as const;

// Passage-mode repeat type (entity/PassageModeType.java).
export const PassageModeType = {
  WEEKLY: 1,
  MONTHLY: 2,
} as const;

// All seven weekdays set — the bitmask the SDK sends for an everyday passage-mode
// window (each of bits 0–6 = one day). Used to express "keep unlocked, all week".
export const PASSAGE_ALL_WEEK = 0x7f;

// IC/FR enrollment status bytes (constant/ICOperate.java)
export const ICStatus = {
  ADD_SUCCESS: 0x01,
  ENTER_ADD_MODE: 0x02,
  FR_PROGRESS: 0x03,
} as const;

// Response status (constant/CommandResponse.java)
export const CommandResponse = {
  SUCCESS: 0x01,
  FAILED: 0x00,
} as const;

/**
 * Lock-side error codes (entity/LockError.java). On a failed response the decrypted data is
 * [cmd][0x00][errorCode]; this maps that errorCode to a message. The eKey-validity ones (13/14/17)
 * are what the LOCK itself returns when it enforces a credential's window/revocation.
 */
export const LockErrorCode: Record<number, string> = {
  1: 'Operation failed',
  2: 'No permission (not administrator)',
  8: 'Invalid dynamic code',
  13: 'eKey invalid — lock flag position too low (revoked)',
  14: 'eKey expired',
  15: 'Invalid password length',
  17: 'eKey not yet effective',
  27: 'Invalid command',
  28: 'Lock frozen',
  29: 'Invalid vendor string',
  32: 'Invalid parameter',
  49: 'Key invalid — lock may have been reset',
};

export function lockErrorMessage(code: number): string {
  return LockErrorCode[code] ?? `lock error code ${code}`;
}
