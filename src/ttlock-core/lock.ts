// @ts-nocheck — vendored from the upstream ttlock-core module. This portable
// TTLock protocol core is type-checked in its source repo; keyper's stricter tsconfig
// (noUncheckedIndexedAccess, exactOptionalPropertyTypes) flags only style issues here.
// Suppressed to keep this a faithful copy that can be re-synced from upstream.

/**
 * High-level lock orchestration — the portable "SDK" surface. Platform-free: it talks to a
 * BleTransport and a Crypto only, so the exact same logic runs over Capacitor BLE, Web Bluetooth, a
 * Node adapter, or a mock. Each command is request/response: we send one frame and await the next
 * notification frame (single in-flight), reassembled by FrameParser.
 *
 * Init order follows the hardware-verified TTLock flow; every payload is the decompiled-SDK layout
 * (see protocol/commands.ts). On a factory lock: INIT → GET_AES_KEY → ADD_ADMIN → CALIBRATE →
 * SEARCH_FEATURE. Lock/unlock: CHECK_USER_TIME (challenge) → UNLOCK / FUNCTION_LOCK.
 */
import {
  buildFrame,
  FrameParser,
  DEFAULT_V3,
  type LockVersion,
  type ParsedFrame,
} from './protocol/envelope';
import {
  CommandType,
  CommandResponse,
  lockErrorMessage,
} from './protocol/constants';
import { toHex, fromHex } from './protocol/bytes';
import {
  buildGetAesKey,
  buildAddAdmin,
  buildCheckAdmin,
  buildCheckRandom,
  parseAdminChallenge,
  buildSearchFeature,
  buildOperateFinished,
  buildCheckUserTime,
  buildUnlock,
  buildLock,
  buildTimeCalibrate,
  buildAddPasscode,
  buildDeletePasscode,
  buildClearPasscodes,
  buildICEnterAddMode,
  buildAddICWithNumber,
  buildModifyIC,
  buildDeleteIC,
  buildClearIC,
  buildSearchIC,
  buildFREnterAddMode,
  buildModifyFR,
  buildDeleteFR,
  buildSearchFR,
  parseFRResponse,
  parseFRList,
  FRAddStatus,
  buildSetAutoLock,
  buildAddPassageModeAllDay,
  buildClearPassageMode,
  buildSetSound,
  buildSetSwitch,
  parsePsFromLock,
  parseICResponse,
  ICAddStatus,
  randomU32,
  type PasscodeType,
} from './protocol/commands';
import { defaultCrypto, type BleTransport, type Crypto } from './transport';
import type { LockData, OperationResult } from './types';

const IC_ENROLL_TIMEOUT_MS = 30000; // give the user time to swipe a card
const FR_ENROLL_TIMEOUT_MS = 60000; // fingerprints need several presses

const RESP_TIMEOUT_MS = 6000;

export interface TTLockOptions {
  crypto?: Crypto;
  /** Lock's timezone offset in ms (defaults to host local). */
  lockOffsetMs?: number;
  /** Called with every decrypted response frame — handy for debugging real hardware. */
  onResponse?: (cmd: number, data: Uint8Array) => void;
}

export class TTLock {
  private crypto: Crypto;
  private key: Uint8Array = new Uint8Array();
  private version: LockVersion = DEFAULT_V3;
  private parser: FrameParser;
  /** Handler for incoming frames; returns true when it has consumed the response (cleared). */
  private pending: ((f: ParsedFrame) => boolean) | null = null;
  private lockOffsetMs?: number;
  private onResponse?: (cmd: number, data: Uint8Array) => void;

  constructor(
    private transport: BleTransport,
    opts: TTLockOptions = {},
  ) {
    this.crypto = opts.crypto ?? defaultCrypto;
    this.lockOffsetMs = opts.lockOffsetMs;
    this.onResponse = opts.onResponse;
    this.parser = new FrameParser(this.crypto, () => this.key);
  }

  async connect(): Promise<void> {
    this.transport.onNotify((chunk) => {
      for (const frame of this.parser.push(chunk)) {
        this.onResponse?.(frame.command, frame.data);
        if (this.pending && this.pending(frame)) this.pending = null;
      }
    });
    await this.transport.connect();
  }

  async disconnect(): Promise<void> {
    await this.transport.disconnect();
  }

  /** Send one command frame and await the lock's response frame. */
  private send(command: number, plaintext: Uint8Array): Promise<ParsedFrame> {
    return this.sendUntil(command, plaintext, () => true);
  }

  /**
   * Send a command and await frames until `isDone(frame)` is true (resolving with that frame).
   * `onFrame` sees every intermediate frame (e.g. IC "enter add mode" before "add success").
   * Used for multi-notification flows like IC/fingerprint enrollment.
   */
  private sendUntil(
    command: number,
    plaintext: Uint8Array,
    isDone: (f: ParsedFrame) => boolean,
    onFrame?: (f: ParsedFrame) => void,
    timeoutMs = RESP_TIMEOUT_MS,
  ): Promise<ParsedFrame> {
    const frame = buildFrame(this.version, command, plaintext, this.crypto, this.key);
    return new Promise<ParsedFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending) {
          this.pending = null;
          reject(new Error(`command 0x${command.toString(16)} timed out`));
        }
      }, timeoutMs);
      this.pending = (f) => {
        onFrame?.(f);
        if (!isDone(f)) return false;
        clearTimeout(timer);
        resolve(f);
        return true;
      };
      this.transport.write(frame).catch((e) => {
        clearTimeout(timer);
        this.pending = null;
        reject(e);
      });
    });
  }

  // ── Pairing / init ────────────────────────────────────────────────────────
  /**
   * Initialise a factory-reset V3 lock and return its full admin credentials.
   * `mac` is supplied by the caller (from the scan result) since BLE on web/iOS hides it.
   *
   * Sequence is the decompiled-SDK V3 path (l.java:60-67, response-driven): GET_AES_KEY → ADD_ADMIN
   * → (calibrate) → (feature). NOTE: V3 locks do NOT take INITIALIZATION (0x45) first — that's the
   * default branch for older lock types, and sending it makes a V3 lock drop the BLE link.
   */
  async initLock(name: string, mac: string, pairingKey: Uint8Array): Promise<LockData> {
    if (pairingKey?.length !== 16) throw new Error('A pairing key is required for lock adoption');
    this.key = pairingKey.slice();
    this.version = DEFAULT_V3;

    // 1) GET_AES_KEY ("SCIENER") under the default key; the decrypted response IS the new per-lock
    //    key (the lock encrypts that response with the default key too). Its header also carries the
    //    lock's real version, which we adopt for all subsequent commands.
    const keyResp = await this.send(CommandType.GET_AES_KEY, buildGetAesKey());
    // Response is [cmd][status][16-byte key]; the key is in `payload` (offset 2 of decrypted data).
    if (keyResp.payload.length < 16) throw new Error('lock did not return a 16-byte AES key');
    this.key = keyResp.payload.subarray(0, 16);
    this.version = keyResp.version;

    // 2) ADD_ADMIN with random adminPs + unlockKey (now under the per-lock key).
    const adminPs = randomU32();
    const unlockKey = randomU32();
    await this.send(CommandType.ADD_ADMIN, buildAddAdmin(adminPs, unlockKey));

    // 3) Read the feature bitmask (decompiled order: ADD_ADMIN → SEARCH_FEATURE).
    let features: string | undefined;
    try {
      const feat = await this.send(CommandType.SEARCH_DEVICE_FEATURE, buildSearchFeature());
      features = toHex(feat.payload);
    } catch {
      /* non-fatal */
    }

    // 4) COMMIT the init transaction with OPERATE_FINISHED (0x57, empty payload). Without this the
    //    lock rolls the just-added admin back on disconnect ("Bluetooth Administrator Deleted").
    //    This is a.c(int)→cmd 87, the terminal step once the feature-config queue drains.
    await this.send(CommandType.GET_ALARM_OR_OPERATION_FINISHED, buildOperateFinished());

    return {
      id: cryptoRandomId(),
      name,
      mac,
      role: 'admin',
      version: this.version,
      aesKey: toHex(this.key),
      unlockKey,
      adminPs,
      features,
      createdAt: Date.now(),
    };
  }

  /** Load stored credentials (admin or eKey) into this connection before lock/unlock. */
  loadCredentials(lock: LockData): void {
    this.key = fromHex(lock.aesKey);
    this.version = lock.version;
  }

  // ── Control ─────────────────────────────────────────────────────────────────
  async unlock(lock: LockData): Promise<OperationResult> {
    return this.control(lock, 'unlock');
  }

  async lock(lock: LockData): Promise<OperationResult> {
    return this.control(lock, 'lock');
  }

  private async control(lock: LockData, action: 'lock' | 'unlock'): Promise<OperationResult> {
    // No app-side validity gate: the eKey's window is passed to the lock in CHECK_USER_TIME and the
    // LOCK enforces it (returning error 14 "expired" / 17 "not yet effective" / 13 "flag too low").
    this.loadCredentials(lock);

    const start = lock.validFrom ? new Date(lock.validFrom) : new Date(Date.UTC(2000, 0, 1));
    const end = lock.validTo ? new Date(lock.validTo) : new Date(Date.UTC(2099, 11, 31));
    const userResp = await this.send(
      CommandType.CHECK_USER_TIME,
      buildCheckUserTime({ start, end, uid: 0, lockOffsetMs: this.lockOffsetMs }),
    );
    // If the lock rejected the credential's window, it returns an error here instead of psFromLock.
    if (userResp.responseCode !== undefined && userResp.responseCode !== CommandResponse.SUCCESS) {
      return { success: false, error: lockErrorMessage(userResp.payload[0] ?? 0) };
    }
    // psFromLock is the first 4 bytes of the response payload (after the [cmd][status] prefix).
    const psFromLock = parsePsFromLock(userResp.payload);

    const now = new Date();
    const cmd = action === 'unlock' ? CommandType.UNLOCK : CommandType.FUNCTION_LOCK;
    const payload =
      action === 'unlock'
        ? buildUnlock(psFromLock, lock.unlockKey, now, this.lockOffsetMs)
        : buildLock(psFromLock, lock.unlockKey, now);
    const resp = await this.send(cmd, payload);

    if (resp.responseCode !== undefined && resp.responseCode !== CommandResponse.SUCCESS) {
      return { success: false, error: lockErrorMessage(resp.payload[0] ?? 0) };
    }
    // Unlock response payload begins with the battery level (best-effort).
    const battery = resp.payload.length > 0 ? resp.payload[0] : undefined;
    return { success: true, battery };
  }

  // ── Admin: time, passcodes, IC cards ─────────────────────────────────────────
  /**
   * Sync the lock's clock. Calibrate uses the CONTROL auth path (CHECK_USER_TIME → TIME_CALIBRATE,
   * per a.b→a.c in the SDK), NOT the admin path. A correct clock is what makes time-bound passcodes/
   * cards tamper-resistant: the LOCK owns the window and checks it against this clock.
   */
  async syncTime(lock: LockData): Promise<OperationResult> {
    if (lock.role !== 'admin') throw new Error('only an admin can sync the lock clock');
    this.loadCredentials(lock);
    const ok = await this.calibrateViaUserTime();
    return ok ? { success: true } : { success: false, error: 'lock rejected time calibration' };
  }

  /** Assumes credentials are already loaded. CHECK_USER_TIME (wide window) → TIME_CALIBRATE. */
  private async calibrateViaUserTime(): Promise<boolean> {
    const userResp = await this.send(
      CommandType.CHECK_USER_TIME,
      buildCheckUserTime({
        start: new Date(Date.UTC(2000, 0, 1)),
        end: new Date(Date.UTC(2099, 11, 31)),
        uid: 0,
        lockOffsetMs: this.lockOffsetMs,
      }),
    );
    if (userResp.responseCode !== undefined && userResp.responseCode !== CommandResponse.SUCCESS) {
      throw new Error(lockErrorMessage(userResp.payload[0] ?? 0));
    }
    const calResp = await this.send(
      CommandType.TIME_CALIBRATE,
      buildTimeCalibrate(new Date(), this.lockOffsetMs),
    );
    return calResp.responseCode === undefined || calResp.responseCode === CommandResponse.SUCCESS;
  }

  /**
   * Prepare for an admin management op: load credentials and authenticate via CHECK_ADMIN (0x41).
   * The official flow is CHECK_ADMIN → operation with NOTHING in between (l.java a.a(TransferData));
   * inserting any other command here makes the lock reject the operation with NO_PERMISSION.
   */
  private async beginAdmin(lock: LockData): Promise<void> {
    if (lock.role !== 'admin' || lock.adminPs == null) {
      throw new Error('this operation requires admin credentials');
    }
    this.loadCredentials(lock);
    // 1) CHECK_ADMIN → returns a 4-byte challenge in its response payload.
    const adminResp = await this.send(CommandType.CHECK_ADMIN, buildCheckAdmin(lock.adminPs));
    if (
      adminResp.responseCode !== undefined &&
      adminResp.responseCode !== CommandResponse.SUCCESS
    ) {
      throw new Error(`admin authentication failed (status ${adminResp.responseCode})`);
    }
    const challenge = parseAdminChallenge(adminResp.payload);
    // 2) CHECK_RANDOM = (challenge + unlockKey) — this is what actually authorises the session.
    const randResp = await this.send(
      CommandType.CHECK_RANDOM,
      buildCheckRandom(challenge, lock.unlockKey),
    );
    if (randResp.responseCode !== undefined && randResp.responseCode !== CommandResponse.SUCCESS) {
      throw new Error(`admin random check failed (status ${randResp.responseCode})`);
    }
  }

  /** Add a keyboard passcode. `period` requires start+end; `permanent` ignores end. */
  async addPasscode(
    lock: LockData,
    opts: { code: string; type: PasscodeType; start?: Date; end?: Date },
  ): Promise<OperationResult> {
    this.loadCredentials(lock);
    // Time-bound codes are only meaningful if the lock clock is right — sync it first (best-effort).
    if (opts.type === 'period') {
      try {
        await this.calibrateViaUserTime();
      } catch {
        /* leave the clock as-is; the window may be off */
      }
    }
    await this.beginAdmin(lock);
    // Permanent codes use a fixed past start so they validate even if the lock clock isn't synced.
    const start =
      opts.start ?? (opts.type === 'permanent' ? new Date(Date.UTC(2020, 0, 1)) : new Date());
    const end = opts.end ?? new Date(Date.UTC(2099, 11, 31));
    const payload = buildAddPasscode(opts.code, opts.type, start, end, this.lockOffsetMs);
    const resp = await this.send(CommandType.MANAGE_KEYBOARD_PASSWORD, payload);
    return this.toResult(resp);
  }

  async deletePasscode(lock: LockData, code: string, type: PasscodeType): Promise<OperationResult> {
    await this.beginAdmin(lock);
    const resp = await this.send(
      CommandType.MANAGE_KEYBOARD_PASSWORD,
      buildDeletePasscode(code, type),
    );
    return this.toResult(resp);
  }

  async clearPasscodes(lock: LockData): Promise<OperationResult> {
    await this.beginAdmin(lock);
    const resp = await this.send(CommandType.MANAGE_KEYBOARD_PASSWORD, buildClearPasscodes());
    return this.toResult(resp);
  }

  /**
   * Enroll an IC card by swipe. Sends "enter add mode", invokes `onPrompt` when the lock is ready
   * for a swipe, then waits (up to 30s) for the card to be read. Optionally sets a validity period.
   */
  async addICCard(
    lock: LockData,
    opts: { start?: Date; end?: Date } = {},
    onPrompt?: () => void,
  ): Promise<OperationResult & { cardNumber?: string }> {
    await this.beginAdmin(lock);
    const resp = await this.sendUntil(
      CommandType.IC_MANAGE,
      buildICEnterAddMode(),
      (f) => parseICResponse(f.data).status === ICAddStatus.ADD_SUCCESS,
      (f) => {
        if (parseICResponse(f.data).status === ICAddStatus.ENTER_ADD_MODE) onPrompt?.();
      },
      IC_ENROLL_TIMEOUT_MS,
    );
    const { cardNumber } = parseICResponse(resp.data);
    if (cardNumber && (opts.start || opts.end)) {
      const start = opts.start ?? new Date();
      const end = opts.end ?? new Date(Date.UTC(2099, 11, 31));
      await this.send(
        CommandType.IC_MANAGE,
        buildModifyIC(cardNumber, start, end, this.lockOffsetMs),
      );
    }
    return { success: true, cardNumber };
  }

  /**
   * Add a KNOWN card number without a swipe (bulk provisioning). Permanent validity.
   * keyper addition — mirrors the gateway's addICCardByNumber so a phone acting as a
   * temporary gateway can run `ensure_card` ops. (Not in upstream ttlock-core.)
   */
  async addICCardByNumber(lock: LockData, card: string): Promise<OperationResult> {
    await this.beginAdmin(lock);
    const start = new Date(Date.UTC(2020, 0, 1));
    const end = new Date(Date.UTC(2099, 11, 31));
    const resp = await this.send(
      CommandType.IC_MANAGE,
      buildAddICWithNumber(card, start, end, this.lockOffsetMs),
    );
    return this.toResult(resp);
  }

  async deleteICCard(lock: LockData, cardNumber: string): Promise<OperationResult> {
    await this.beginAdmin(lock);
    const resp = await this.send(CommandType.IC_MANAGE, buildDeleteIC(cardNumber));
    return this.toResult(resp);
  }

  /** Read capabilities without re-pairing or changing the lock's credentials. */
  async readFeatures(lock: LockData): Promise<OperationResult & { features?: string }> {
    await this.beginAdmin(lock);
    const resp = await this.send(CommandType.SEARCH_DEVICE_FEATURE, buildSearchFeature());
    const result = this.toResult(resp);
    if (!result.success) return result;
    if (resp.payload.length < 5 || (resp.payload.length - 1) % 4 !== 0) {
      return { success: false, error: 'capability read: invalid feature bytes' };
    }
    return { success: true, features: toHex(resp.payload) };
  }

  /** Read battery from a read-only IC SEARCH response. */
  async readBattery(lock: LockData): Promise<OperationResult & { battery?: number }> {
    await this.beginAdmin(lock);
    const resp = await this.send(CommandType.IC_MANAGE, buildSearchIC(0));
    if (resp.responseCode !== undefined && resp.responseCode !== CommandResponse.SUCCESS) {
      return { success: false, error: `lock returned status ${resp.responseCode}` };
    }
    if (resp.data.length < 3) return { success: false, error: 'battery read: short response' };
    return { success: true, battery: resp.data[2] };
  }

  // ── Fingerprints — keyper additions (protocol mirrors IC, 6-byte numbers) ────

  /**
   * Enroll a fingerprint at the lock. Sends "enter add mode", then relays the
   * lock's live enrollment progress via `onProgress`: first the number of presses
   * it wants, then a tick per successful press. Resolves on ADD_SUCCESS with the
   * lock-assigned fingerprint number, optionally stamping a validity period.
   */
  async addFingerprint(
    lock: LockData,
    opts: { start?: Date; end?: Date } = {},
    onProgress?: (p: { pressesRequired?: number; collected?: number }) => void,
  ): Promise<OperationResult & { fingerprintNumber?: string }> {
    await this.beginAdmin(lock);
    const resp = await this.sendUntil(
      CommandType.FR_MANAGE,
      buildFREnterAddMode(),
      (f) => parseFRResponse(f.data).status === FRAddStatus.ADD_SUCCESS,
      (f) => {
        const p = parseFRResponse(f.data);
        if (p.status === FRAddStatus.ENTER_ADD_MODE)
          onProgress?.({ pressesRequired: p.pressesRequired });
        else if (p.status === FRAddStatus.COLLECTING) onProgress?.({ collected: p.collected });
      },
      FR_ENROLL_TIMEOUT_MS,
    );
    const { frNumber } = parseFRResponse(resp.data);
    if (!frNumber) return { success: false, error: 'lock did not return a fingerprint number' };
    if (opts.start || opts.end) {
      const start = opts.start ?? new Date();
      const end = opts.end ?? new Date(Date.UTC(2099, 11, 31));
      await this.send(
        CommandType.FR_MANAGE,
        buildModifyFR(frNumber, start, end, this.lockOffsetMs),
      );
    }
    return { success: true, fingerprintNumber: frNumber };
  }

  async deleteFingerprint(lock: LockData, fingerprintNumber: string): Promise<OperationResult> {
    await this.beginAdmin(lock);
    const resp = await this.send(CommandType.FR_MANAGE, buildDeleteFR(fingerprintNumber));
    return this.toResult(resp);
  }

  /** List the fingerprint numbers enrolled on the lock (read-only, pages until done). */
  async searchFingerprints(lock: LockData): Promise<OperationResult & { numbers?: string[] }> {
    await this.beginAdmin(lock);
    const numbers: string[] = [];
    let seq = 0;
    // 0xFFFF terminates; the guard caps a malformed echo loop.
    for (let page = 0; page < 64; page++) {
      const resp = await this.send(CommandType.FR_MANAGE, buildSearchFR(seq));
      if (resp.responseCode !== undefined && resp.responseCode !== CommandResponse.SUCCESS) {
        return { success: false, error: `lock returned status ${resp.responseCode}` };
      }
      const { next, numbers: batch } = parseFRList(resp.data);
      numbers.push(...batch);
      if (next === 0xffff || next <= seq) break;
      seq = next;
    }
    return { success: true, numbers };
  }

  async clearICCards(lock: LockData): Promise<OperationResult> {
    await this.beginAdmin(lock);
    const resp = await this.send(CommandType.IC_MANAGE, buildClearIC());
    return this.toResult(resp);
  }

  // ── Settings ──────────────────────────────────────────────────────────────
  // Lock-behaviour toggles. Each is an admin management op (CHECK_ADMIN →
  // CHECK_RANDOM → command), like passcode/IC management.

  /** Set the auto-lock delay in seconds (0 disables auto-lock). */
  async setAutoLock(lock: LockData, seconds: number): Promise<OperationResult> {
    await this.beginAdmin(lock);
    const resp = await this.send(CommandType.AUTO_LOCK_MANAGE, buildSetAutoLock(seconds));
    return this.toResult(resp);
  }

  /** Turn passage mode (keep-unlocked) on (all-day, every-day) or off (clear). */
  async setPassageMode(lock: LockData, enabled: boolean): Promise<OperationResult> {
    await this.beginAdmin(lock);
    const payload = enabled ? buildAddPassageModeAllDay() : buildClearPassageMode();
    const resp = await this.send(CommandType.CONFIGURE_PASSAGE_MODE, payload);
    return this.toResult(resp);
  }

  /** Set the lock's sound volume: 0 mutes, 1–5 select a loudness level. */
  async setSound(lock: LockData, volume: number): Promise<OperationResult> {
    await this.beginAdmin(lock);
    const resp = await this.send(CommandType.AUDIO_MANAGE, buildSetSound(volume));
    return this.toResult(resp);
  }

  /**
   * Set the privacy-lock and reset-button switches. The lock takes both in one
   * frame, so callers must pass both desired states together.
   */
  async setSwitches(
    lock: LockData,
    opts: { privacyLock: boolean; resetButton: boolean },
  ): Promise<OperationResult> {
    await this.beginAdmin(lock);
    const resp = await this.send(
      CommandType.SWITCH,
      buildSetSwitch(opts.privacyLock, opts.resetButton),
    );
    return this.toResult(resp);
  }

  private toResult(resp: ParsedFrame): OperationResult {
    const ok = resp.responseCode === undefined || resp.responseCode === CommandResponse.SUCCESS;
    return ok
      ? { success: true }
      : { success: false, error: `lock returned status ${resp.responseCode}` };
  }
}

function cryptoRandomId(): string {
  // RFC4122-ish; good enough for a local record id.
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (g.crypto?.randomUUID) return g.crypto.randomUUID();
  return 'lock-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}
