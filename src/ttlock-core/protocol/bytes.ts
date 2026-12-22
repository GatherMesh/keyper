// @ts-nocheck — vendored from the upstream ttlock-core module. This portable
// TTLock protocol core is type-checked in its source repo; keyper's stricter tsconfig
// (noUncheckedIndexedAccess, exactOptionalPropertyTypes) flags only style issues here.
// Suppressed to keep this a faithful copy that can be re-synced from upstream.

/** Small big-endian byte helpers (match DigitUtil.integerToByteArray / shortToByteArray). */

export function u32be(n: number): Uint8Array {
  const b = new Uint8Array(4);
  b[0] = (n >>> 24) & 0xff;
  b[1] = (n >>> 16) & 0xff;
  b[2] = (n >>> 8) & 0xff;
  b[3] = n & 0xff;
  return b;
}

export function readU32be(b: Uint8Array, off = 0): number {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
}

export function u16be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
}

export function readU16be(b: Uint8Array, off = 0): number {
  return ((b[off] << 8) | b[off + 1]) & 0xffff;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Big-endian byte array → number (for card numbers up to 2^53). */
export function bytesToIntBE(b: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < b.length; i++) n = n * 256 + b[i];
  return n;
}

/** Numeric string → big-endian card-number bytes: 4 bytes if ≤10 digits, else 8 bytes. */
export function cardNumberBytes(card: string): Uint8Array {
  if (card.length > 10) {
    let v = BigInt(card);
    const out = new Uint8Array(8);
    for (let i = 7; i >= 0; i--) {
      out[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    return out;
  }
  return u32be(Number(card) >>> 0);
}

/**
 * Numeric string → 6-byte big-endian fingerprint number (DigitUtil.longToByteArrayWithLen(j, 6)).
 * Fingerprint numbers are 6 bytes on the wire, < 2^48, so plain number math is exact. keyper addition.
 */
export function frNumberBytes(no: string): Uint8Array {
  let v = Number(no);
  const out = new Uint8Array(6);
  for (let i = 5; i >= 0; i--) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  return out;
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}
