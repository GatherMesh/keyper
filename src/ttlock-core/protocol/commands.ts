// @ts-nocheck — vendored from the upstream ttlock-core module. This portable
// TTLock protocol core is type-checked in its source repo; keyper's stricter tsconfig
// (noUncheckedIndexedAccess, exactOptionalPropertyTypes) flags only style issues here.
// Suppressed to keep this a faithful copy that can be re-synced from upstream.

/**
 * Per-command plaintext payload builders and response parsers.
 *
 * Every layout here is taken from the decompiled SDK (authoritative):
 *   - ADD_ADMIN:        api/e.java:52-62   adminPs(4 BE) + unlockKey(4 BE) + "SCIENER"
 *   - CHECK_USER_TIME:  api/e.java:375-383 start(5) + end(5) + lockFlagPos(3 BE) + uid(4 BE)
 *   - UNLOCK:           api/e.java:481-508 sum(4 BE) + unixSec(4 BE) + yyMMddHHmmss(6) + floorCount(1)
 *   - FUNCTION_LOCK:    api/e.java:403-413 sum(4 BE) + unixSec(4 BE)
 *   - TIME_CALIBRATE:   yyMMddHHmmss(6)
 * `integerToByteArray` (DigitUtil.java:85-92) is BIG-endian; all u32/u16 fields are BE.
 * The unlock "sum" is `getUnlockPwdBytes_new = integerToByteArray((int)(psFromLock + unlockKey))`.
 */
import {
  SCIENER,
  KeyboardPwdType,
  PwdOperateType,
  ICOperate,
  AutoLockOperate,
  PassageModeOperate,
  PassageModeType,
  PASSAGE_ALL_WEEK,
} from './constants';
import {
  u32be,
  u16be,
  readU32be,
  readU16be,
  concat,
  cardNumberBytes,
  bytesToIntBE,
  frNumberBytes,
} from './bytes';
import { dateToBytes5, dateToBytes6 } from './datetime';

export const buildInit = (): Uint8Array => new Uint8Array(0);

export const buildGetAesKey = (): Uint8Array => SCIENER.slice();

export const buildSearchFeature = (): Uint8Array => new Uint8Array(0);

/** OPERATE_FINISHED (0x57): empty payload — commits the init transaction (a.c(int) → cmd 87). */
export const buildOperateFinished = (): Uint8Array => new Uint8Array(0);

/** ADD_ADMIN (0x56): adminPs(4 BE) + unlockKey(4 BE) + "SCIENER" = 15 bytes. */
export function buildAddAdmin(adminPs: number, unlockKey: number): Uint8Array {
  return concat(u32be(adminPs >>> 0), u32be(unlockKey >>> 0), SCIENER);
}

/**
 * CHECK_ADMIN (0x41): adminPs(4 BE) + lockFlagPos(3 BE) + uid(4 BE) = 11 bytes (e.java:346).
 * Authenticates the admin for the connection — REQUIRED before any management op (passcode, IC,
 * calibrate) or the lock returns NO_PERMISSION (error 0x02).
 */
export function buildCheckAdmin(adminPs: number, lockFlagPos = 0, uid = 0): Uint8Array {
  return concat(
    u32be(adminPs >>> 0),
    new Uint8Array([(lockFlagPos >> 16) & 0xff, (lockFlagPos >> 8) & 0xff, lockFlagPos & 0xff]),
    u32be(uid >>> 0),
  );
}

/** TIME_CALIBRATE (0x43): yyMMddHHmmss (6 bytes). */
export function buildTimeCalibrate(now: Date, lockOffsetMs?: number): Uint8Array {
  return dateToBytes6(now, lockOffsetMs);
}

/** lockFlagPos as 3-byte big-endian. */
function flagPos3(pos: number): Uint8Array {
  return new Uint8Array([(pos >> 16) & 0xff, (pos >> 8) & 0xff, pos & 0xff]);
}

export interface CheckUserTimeArgs {
  start: Date;
  end: Date;
  uid?: number;
  lockFlagPos?: number;
  lockOffsetMs?: number;
}

/** CHECK_USER_TIME (0x55): start(5) + end(5) + lockFlagPos(3 BE) + uid(4 BE) = 17 bytes. */
export function buildCheckUserTime(args: CheckUserTimeArgs): Uint8Array {
  return concat(
    dateToBytes5(args.start, args.lockOffsetMs),
    dateToBytes5(args.end, args.lockOffsetMs),
    flagPos3(args.lockFlagPos ?? 0),
    u32be((args.uid ?? 0) >>> 0),
  );
}

/** The lock's 4-byte challenge: first 4 bytes of the decrypted CHECK_USER_TIME response. */
export function parsePsFromLock(data: Uint8Array): number {
  return readU32be(data, 0);
}

/** unlock/lock authorisation value: (psFromLock + unlockKey) mod 2^32. */
export function unlockSum(psFromLock: number, unlockKey: number): number {
  return (psFromLock + unlockKey) >>> 0;
}

/**
 * CHECK_RANDOM (0x30): proves admin authorisation after CHECK_ADMIN. Payload is the 4-byte BE
 * (adminChallenge + unlockKey) — identical math to unlock (a.java:391 → e.b → integerToByteArray).
 * The lock refuses management ops (NO_PERMISSION) until this succeeds.
 */
export function buildCheckRandom(challenge: number, unlockKey: number): Uint8Array {
  return u32be(unlockSum(challenge, unlockKey));
}

/** The 4-byte admin challenge from the CHECK_ADMIN response payload. */
export const parseAdminChallenge = parsePsFromLock;

/** UNLOCK (0x47): sum(4 BE) + unixSec(4 BE) + yyMMddHHmmss(6) + floorCount(1) = 15 bytes. */
export function buildUnlock(
  psFromLock: number,
  unlockKey: number,
  now: Date,
  lockOffsetMs?: number,
): Uint8Array {
  return concat(
    u32be(unlockSum(psFromLock, unlockKey)),
    u32be(Math.floor(now.getTime() / 1000) >>> 0),
    dateToBytes6(now, lockOffsetMs),
    new Uint8Array([0]), // floor count = 0 (non-lift lock)
  );
}

/** FUNCTION_LOCK (0x58): sum(4 BE) + unixSec(4 BE) = 8 bytes. */
export function buildLock(psFromLock: number, unlockKey: number, now: Date): Uint8Array {
  return concat(
    u32be(unlockSum(psFromLock, unlockKey)),
    u32be(Math.floor(now.getTime() / 1000) >>> 0),
  );
}

/** Random positive u32 for adminPs / unlockKey (matches the app generating Math.random()*1e8). */
export function randomU32(): number {
  return Math.floor(Math.random() * 0x7fffffff) >>> 0;
}

// ── PIN codes — MANAGE_KEYBOARD_PASSWORD (0x03) — e.java:765 ───────────────────
// digits → ASCII bytes ('1' → 0x31), matching str.getBytes() in the SDK.
function asciiDigits(code: string): Uint8Array {
  return new Uint8Array(Array.from(code, (c) => c.charCodeAt(0)));
}

export type PasscodeType = 'permanent' | 'period';

/**
 * Add a keyboard passcode.
 *  permanent: [op=2][type=1][len][code…][start 5]
 *  period:    [op=2][type=3][len][code…][start 5][end 5]
 */
export function buildAddPasscode(
  code: string,
  type: PasscodeType,
  start: Date,
  end: Date,
  lockOffsetMs?: number,
): Uint8Array {
  const codeBytes = asciiDigits(code);
  const head = new Uint8Array([
    PwdOperateType.ADD,
    type === 'period' ? KeyboardPwdType.PERIOD : KeyboardPwdType.PERMANENT,
    codeBytes.length,
  ]);
  if (type === 'period') {
    return concat(
      head,
      codeBytes,
      dateToBytes5(start, lockOffsetMs),
      dateToBytes5(end, lockOffsetMs),
    );
  }
  return concat(head, codeBytes, dateToBytes5(start, lockOffsetMs));
}

/** Delete one passcode: [op=3][type][len][code…]. */
export function buildDeletePasscode(code: string, type: PasscodeType): Uint8Array {
  const codeBytes = asciiDigits(code);
  const t = type === 'period' ? KeyboardPwdType.PERIOD : KeyboardPwdType.PERMANENT;
  return concat(new Uint8Array([PwdOperateType.REMOVE_ONE, t, codeBytes.length]), codeBytes);
}

/** Clear all passcodes: [op=1]. */
export const buildClearPasscodes = (): Uint8Array => new Uint8Array([PwdOperateType.CLEAR]);

// ── IC cards — IC_MANAGE (0x05) — e.java:1209 ─────────────────────────────────
/** Enter add mode (user then swipes a card): [op=2]. */
export const buildICEnterAddMode = (): Uint8Array => new Uint8Array([ICOperate.ADD]);

/** Add a known card number with validity: [op=2][cardNo 4/8 BE][start 5][end 5]. */
export function buildAddICWithNumber(
  card: string,
  start: Date,
  end: Date,
  lockOffsetMs?: number,
): Uint8Array {
  return concat(
    new Uint8Array([ICOperate.ADD]),
    cardNumberBytes(card),
    dateToBytes5(start, lockOffsetMs),
    dateToBytes5(end, lockOffsetMs),
  );
}

/** Modify a card's validity period: [op=5][cardNo 4/8 BE][start 5][end 5]. */
export function buildModifyIC(
  card: string,
  start: Date,
  end: Date,
  lockOffsetMs?: number,
): Uint8Array {
  return concat(
    new Uint8Array([ICOperate.MODIFY]),
    cardNumberBytes(card),
    dateToBytes5(start, lockOffsetMs),
    dateToBytes5(end, lockOffsetMs),
  );
}

/** Delete one card: [op=3][cardNo 4/8 BE]. */
export function buildDeleteIC(card: string): Uint8Array {
  return concat(new Uint8Array([ICOperate.DELETE]), cardNumberBytes(card));
}

/** Clear all cards: [op=4]. */
export const buildClearIC = (): Uint8Array => new Uint8Array([ICOperate.CLEAR]);

/**
 * Search/list IC cards (read-only): [op=1][sequence 2 BE]. Mutates nothing. keyper
 * uses this purely to sample the battery byte that rides at decrypted offset 2 of
 * the response (V3 has no standalone battery command) — see TTLock.readBattery.
 */
export function buildSearchIC(sequence = 0): Uint8Array {
  return concat(new Uint8Array([ICOperate.SEARCH]), u16be(sequence));
}

/** IC enrollment status (decompiled b(Command,bArr): status at data[4]). */
export const ICAddStatus = { ENTER_ADD_MODE: 2, ADD_SUCCESS: 1 } as const;

export interface ICResponse {
  status: number;
  cardNumber?: string;
}

/**
 * Parse an IC management response. Decrypted layout: [cmd][respCode][op][?][status][cardNo…].
 * status is at offset 4; on ADD_SUCCESS the card number follows (big-endian). Offsets confirmed
 * loosely from the decompiled handler; raw bytes are logged via onResponse to refine on hardware.
 */
export function parseICResponse(data: Uint8Array): ICResponse {
  const status = data.length > 4 ? data[4] : (data[1] ?? 0);
  let cardNumber: string | undefined;
  if (status === ICAddStatus.ADD_SUCCESS && data.length > 5) {
    cardNumber = String(bytesToIntBE(data.subarray(5)));
  }
  return { status, cardNumber };
}

// ── Fingerprints — FR_MANAGE (0x06) — keyper addition ─────────────────────────
// Layouts from the decompiled SDK's FRManage (CommandUtil_V3.java:965, cross-checked
// against api/e.java:1300 in the 3.5.6 aar — byte-identical). The FR command mirrors
// IC_MANAGE with a 6-byte big-endian fingerprint number instead of a 4/8-byte card.

/** Enter fingerprint add mode (user then presses the reader repeatedly): [op=2]. */
export const buildFREnterAddMode = (): Uint8Array => new Uint8Array([ICOperate.ADD]);

/** Set a fingerprint's validity period: [op=5][frNo 6 BE][start 5][end 5]. */
export function buildModifyFR(
  no: string,
  start: Date,
  end: Date,
  lockOffsetMs?: number,
): Uint8Array {
  return concat(
    new Uint8Array([ICOperate.MODIFY]),
    frNumberBytes(no),
    dateToBytes5(start, lockOffsetMs),
    dateToBytes5(end, lockOffsetMs),
  );
}

/** Delete one fingerprint: [op=3][frNo 6 BE]. */
export function buildDeleteFR(no: string): Uint8Array {
  return concat(new Uint8Array([ICOperate.DELETE]), frNumberBytes(no));
}

/** Clear all fingerprints: [op=4]. */
export const buildClearFR = (): Uint8Array => new Uint8Array([ICOperate.CLEAR]);

/** List enrolled fingerprints (read-only): [op=6][sequence 2 BE]. */
export function buildSearchFR(sequence = 0): Uint8Array {
  return concat(new Uint8Array([ICOperate.FR_SEARCH]), u16be(sequence));
}

/**
 * Fingerprint enrollment status (decompiled AddFingerprintCallback dispatch,
 * BluetoothImpl: status at data[4]). COLLECTING fires once per successful press.
 */
export const FRAddStatus = { ENTER_ADD_MODE: 2, ADD_SUCCESS: 1, COLLECTING: 3 } as const;

export interface FRResponse {
  status: number;
  /** ENTER_ADD_MODE: how many presses the lock wants (undefined when it doesn't say). */
  pressesRequired?: number;
  /** COLLECTING: 1-based index of the press that just registered. */
  collected?: number;
  /** ADD_SUCCESS: the lock-assigned fingerprint number (6 bytes BE, as decimal string). */
  frNumber?: string;
}

/**
 * Parse an FR management response frame. Decrypted layout mirrors IC:
 * [cmd][respCode][?][op][status][data…] — status at offset 4, payload from 5.
 *  - ENTER_ADD_MODE: data[5] = presses required (6-byte frames only)
 *  - COLLECTING:     data[5] = press count so far; data[5]==0 means the lock
 *                    re-entered add mode (count then at data[6])
 *  - ADD_SUCCESS:    data[5..10] = fingerprint number (6 bytes BE)
 */
export function parseFRResponse(data: Uint8Array): FRResponse {
  const status = data.length > 4 ? data[4] : (data[1] ?? 0);
  if (status === FRAddStatus.ADD_SUCCESS && data.length >= 11) {
    return { status, frNumber: String(bytesToIntBE(data.subarray(5, 11))) };
  }
  if (status === FRAddStatus.ENTER_ADD_MODE) {
    return data.length >= 6 ? { status, pressesRequired: data[5] } : { status };
  }
  if (status === FRAddStatus.COLLECTING && data.length >= 6) {
    // A zero count is the lock restarting add mode (bad read) — surface as re-enter.
    if (data[5] === 0 && data.length >= 7) {
      return { status: FRAddStatus.ENTER_ADD_MODE, pressesRequired: data[6] };
    }
    return { status, collected: data[5] };
  }
  return { status };
}

/**
 * Parse one FR_SEARCH page. The list payload starts at decrypted offset 4 (after
 * [cmd][respCode][battery][op]): [seq 2 BE][entries…], each entry frNo(6) +
 * start(5) + end(5). A seq of 0xFFFF means no further pages.
 */
export function parseFRList(data: Uint8Array): { next: number; numbers: string[] } {
  const numbers: string[] = [];
  if (data.length < 6) return { next: 0xffff, numbers };
  const next = readU16be(data, 4);
  for (let off = 6; off + 16 <= data.length; off += 16) {
    numbers.push(String(bytesToIntBE(data.subarray(off, off + 6))));
  }
  return { next, numbers };
}

// ── Lock settings ─────────────────────────────────────────────────────────────
// The five "lock behaviour" toggles, each an admin op like passcode/IC management.
// Layouts are taken from the decompiled SDK (api/e.java); references inline.

/**
 * AUTO_LOCK_MANAGE (0x36) set: [op=2][seconds 2 BE] (e.java:1360 `a(cmd,b,s,key)`).
 * `seconds` is how long after an unlock the lock re-locks itself; 0 disables
 * auto-lock entirely (the lock then only locks on command / manual turn).
 */
export function buildSetAutoLock(seconds: number): Uint8Array {
  const s = Math.max(0, Math.min(0xffff, Math.round(seconds)));
  return concat(new Uint8Array([AutoLockOperate.MODIFY]), u16be(s));
}

/** AUTO_LOCK_MANAGE (0x36) query current time: [op=1]. */
export const buildGetAutoLock = (): Uint8Array => new Uint8Array([AutoLockOperate.SEARCH]);

/**
 * CONFIGURE_PASSAGE_MODE (0x66) add an all-day, every-day window so the lock stays
 * unlocked: [op=2][modeType=weekly][weekdays][month=0][startH][startM][endH][endM]
 * (e.java:415 `b(cmd,transferData,b)`; weekday byte from PassageModeConfig). The
 * window is 00:00–23:59 across all seven days. BEST-EFFORT layout (no hardware in
 * this repo): the operate/type/time field order is verified, the weekday-bitmask
 * direction is not — refined against real responses via TTLock.onResponse.
 */
export function buildAddPassageModeAllDay(): Uint8Array {
  return new Uint8Array([
    PassageModeOperate.ADD,
    PassageModeType.WEEKLY,
    PASSAGE_ALL_WEEK,
    0, // month (weekly mode ignores it)
    0, // start hour
    0, // start minute
    23, // end hour
    59, // end minute
  ]);
}

/** CONFIGURE_PASSAGE_MODE (0x66) clear all passage windows (turn passage off): [op=4]. */
export const buildClearPassageMode = (): Uint8Array => new Uint8Array([PassageModeOperate.CLEAR]);

/**
 * AUDIO_MANAGE (0x62) set volume (e.java:98 `x(cmd,transferData)`):
 *   off (mute)  → [op=2][0]
 *   level 1–5   → [op=2][1][level][0]
 * `volume` 0 mutes the lock; 1–5 select a loudness level.
 */
export function buildSetSound(volume: number): Uint8Array {
  const SET = 2; // operate type: set/modify
  const v = Math.max(0, Math.min(5, Math.round(volume)));
  if (v === 0) return new Uint8Array([SET, 0]); // [2,0] = off
  return new Uint8Array([SET, 1, v, 0]); // [2,1,level,0]
}

/** AUDIO_MANAGE (0x62) query current volume: [op=1]. */
export const buildGetSound = (): Uint8Array => new Uint8Array([1]);

/**
 * SWITCH (0x68) set feature switches (e.java:1555 `a(cmd,i,i2,key)`):
 *   [op=2][privacyLock 4 BE][resetButton 4 BE].
 * The lock takes both switches in ONE frame, so a caller must always supply both
 * desired states. Each value is 0 (off) or 1 (on). privacyLock locks out remote
 * unlock; resetButton enables/disables the physical reset button.
 */
export function buildSetSwitch(privacyLock: boolean, resetButton: boolean): Uint8Array {
  const SET = 2; // operate type: set/modify
  return concat(new Uint8Array([SET]), u32be(privacyLock ? 1 : 0), u32be(resetButton ? 1 : 0));
}
