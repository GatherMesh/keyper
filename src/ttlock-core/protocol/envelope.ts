// @ts-nocheck — vendored from the upstream ttlock-core module. This portable
// TTLock protocol core is type-checked in its source repo; keyper's stricter tsconfig
// (noUncheckedIndexedAccess, exactOptionalPropertyTypes) flags only style issues here.
// Suppressed to keep this a faithful copy that can be re-synced from upstream.

/**
 * Command frame build + parse for protocol_type >= 5 (the V3/AES generation).
 * Authoritative reference: api/Command.java `buildCommand()` (lines 219-247) and the
 * `Command(byte[])` parse constructor (lines 319-364).
 *
 * Frame (protocol_type >= 5):
 *   [0]=0x7F [1]=0x5A [2]=protoType [3]=subVer [4]=scene [5..6]=groupId(BE)
 *   [7..8]=orgId(BE) [9]=command [10]=encrypt(0xAA) [11]=len [12..12+len-1]=AES(data) [last]=crc8
 */
import { HEADER, APP_COMMAND } from './constants';
import { crc8Maxim } from '../crypto/crc';
import { u16be } from './bytes';
import type { Crypto } from '../transport';

export interface LockVersion {
  protocolType: number;
  subVersion: number;
  scene: number;
  groupId: number;
  orgId: number;
}

/** Default V3 lock version; real values are learned from the INITIALIZATION response. */
export const DEFAULT_V3: LockVersion = {
  protocolType: 5,
  subVersion: 3,
  scene: 1,
  groupId: 1,
  orgId: 1,
};

export interface ParsedFrame {
  version: LockVersion;
  command: number;
  encrypt: number;
  /** Full decrypted response bytes: [cmd][status][payload...] (PKCS7-stripped). */
  data: Uint8Array;
  /** Response status byte (data[1]); 0x01 = success. Undefined for empty responses. */
  responseCode?: number;
  /**
   * Command payload with the leading [cmd][status] stripped — this is what every command parser
   * should read. The decompiled SDK reads responses from offset 2 (copyOfRange(bArr, 2, …)).
   */
  payload: Uint8Array;
  crcValid: boolean;
}

/**
 * Build a full command frame. A non-empty `plaintext` is AES-CBC encrypted with `aesKey`; an EMPTY
 * payload is sent as `length=0` with NO data and NO encryption — this matches the official SDK,
 * where empty commands (INIT 0x45, SEARCH_FEATURE 0x01, OPERATE_FINISHED 0x57) never call setData,
 * so they carry zero bytes. Encrypting an empty payload would emit a stray 16-byte PKCS7 block and
 * the lock rejects the frame (drops the BLE link).
 */
export function buildFrame(
  version: LockVersion,
  command: number,
  plaintext: Uint8Array,
  crypto: Crypto,
  aesKey: Uint8Array,
): Uint8Array {
  const data = plaintext.length === 0 ? plaintext : crypto.aesEncrypt(plaintext, aesKey);
  if (data.length > 255) throw new Error('encrypted payload exceeds single-frame length');
  const org = u16be(version.groupId);
  const subOrg = u16be(version.orgId);
  const frame = new Uint8Array(12 + data.length + 1);
  frame[0] = HEADER[0];
  frame[1] = HEADER[1];
  frame[2] = version.protocolType;
  frame[3] = version.subVersion;
  frame[4] = version.scene;
  frame[5] = org[0];
  frame[6] = org[1];
  frame[7] = subOrg[0];
  frame[8] = subOrg[1];
  frame[9] = command;
  frame[10] = APP_COMMAND;
  frame[11] = data.length;
  frame.set(data, 12);
  frame[frame.length - 1] = crc8Maxim(frame.subarray(0, frame.length - 1));
  return frame;
}

/** Total on-wire length of a protocol>=5 frame given its 12-byte header (incl. crc). */
function frameLength(header12: Uint8Array): number {
  return 12 + header12[11] + 1;
}

/** Parse one complete frame buffer (header..crc). Decrypts data with `aesKey`. */
export function parseFrame(buf: Uint8Array, crypto: Crypto, aesKey: Uint8Array): ParsedFrame {
  const protocolType = buf[2];
  const crcValid = crc8Maxim(buf.subarray(0, buf.length - 1)) === buf[buf.length - 1];
  const len = buf[11];
  const encData = buf.subarray(12, 12 + len);
  const data = encData.length ? crypto.aesDecrypt(encData, aesKey) : new Uint8Array(0);
  return {
    version: {
      protocolType,
      subVersion: buf[3],
      scene: buf[4],
      groupId: (buf[5] << 8) | buf[6],
      orgId: (buf[7] << 8) | buf[8],
    },
    command: buf[9],
    encrypt: buf[10],
    data,
    responseCode: data.length >= 2 ? data[1] : undefined,
    payload: data.length >= 2 ? data.subarray(2) : new Uint8Array(0),
    crcValid,
  };
}

/**
 * Reassembles notification chunks (each up to 20 bytes) into whole frames. The lock streams a
 * response as several notifications; we buffer until we have a full `0x7F 0x5A …` frame (length
 * known from offset 11) then emit it. Tolerates leading garbage and a trailing CRLF.
 */
export class FrameParser {
  private buf: Uint8Array = new Uint8Array(0);

  constructor(
    private crypto: Crypto,
    private aesKeyProvider: () => Uint8Array,
  ) {}

  push(chunk: Uint8Array): ParsedFrame[] {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    return this.drain();
  }

  reset() {
    this.buf = new Uint8Array(0);
  }

  private drain(): ParsedFrame[] {
    const out: ParsedFrame[] = [];
    // Resync to a header.
    for (;;) {
      const start = this.findHeader(this.buf);
      if (start < 0) {
        // keep at most 1 trailing byte (could be a lone 0x7F awaiting 0x5A)
        this.buf = this.buf.subarray(this.buf.length - Math.min(1, this.buf.length));
        break;
      }
      if (start > 0) this.buf = this.buf.subarray(start);
      if (this.buf.length < 12) break; // need the header to know the length
      const total = frameLength(this.buf);
      if (this.buf.length < total) break; // wait for more chunks
      const frameBuf = this.buf.subarray(0, total);
      out.push(parseFrame(frameBuf, this.crypto, this.aesKeyProvider()));
      this.buf = this.buf.subarray(total);
    }
    return out;
  }

  private findHeader(b: Uint8Array): number {
    for (let i = 0; i + 1 < b.length; i++) {
      if (b[i] === HEADER[0] && b[i + 1] === HEADER[1]) return i;
    }
    return -1;
  }
}
