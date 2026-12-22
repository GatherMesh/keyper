// @ts-nocheck — vendored from the upstream ttlock-core module. This portable
// TTLock protocol core is type-checked in its source repo; keyper's stricter tsconfig
// (noUncheckedIndexedAccess, exactOptionalPropertyTypes) flags only style issues here.
// Suppressed to keep this a faithful copy that can be re-synced from upstream.

/**
 * AES-128-CBC with PKCS#7 padding, where the IV is the key itself.
 *
 * This exactly mirrors the official SDK (`util/AESUtil.java`): `Encrypt(data, key, key)` — the same
 * 16-byte array is passed as both the SecretKeySpec and the IvParameterSpec, with
 * `Cipher.getInstance("AES/CBC/PKCS5Padding")` (PKCS5 == PKCS7 for 16-byte blocks).
 *
 * We implement CBC + padding explicitly on top of a raw AES block cipher (aes-js, ECB mode) so the
 * algorithm is transparent and ports 1:1 onto mbedTLS (`mbedtls_aes_crypt_cbc`) on ESP32.
 *
 * The core depends on this through the `Crypto` interface in ../transport, so a host can swap in
 * WebCrypto / a native module if desired. This is the default, dependency-light implementation.
 */
import aesjs from 'aes-js';

const BLOCK = 16;

function pkcs7Pad(data: Uint8Array): Uint8Array {
  const pad = BLOCK - (data.length % BLOCK);
  const out = new Uint8Array(data.length + pad);
  out.set(data, 0);
  out.fill(pad, data.length);
  return out;
}

function pkcs7Unpad(data: Uint8Array): Uint8Array {
  if (data.length === 0 || data.length % BLOCK !== 0) return data;
  const pad = data[data.length - 1];
  if (pad < 1 || pad > BLOCK) return data; // not validly padded; return as-is
  return data.subarray(0, data.length - pad);
}

function xorBlock(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(BLOCK);
  for (let i = 0; i < BLOCK; i++) out[i] = a[i] ^ b[i];
  return out;
}

/** AES-128-CBC encrypt. IV defaults to the key (TTLock convention). */
export function aesEncrypt(plain: Uint8Array, key: Uint8Array, iv: Uint8Array = key): Uint8Array {
  if (key.length !== 16) throw new Error('AES key must be 16 bytes');
  const ecb = new aesjs.AES(key);
  const padded = pkcs7Pad(plain);
  const out = new Uint8Array(padded.length);
  let prev = iv.subarray(0, BLOCK);
  for (let off = 0; off < padded.length; off += BLOCK) {
    const block = padded.subarray(off, off + BLOCK);
    const enc = ecb.encrypt(xorBlock(block, prev));
    out.set(enc, off);
    prev = enc;
  }
  return out;
}

/** AES-128-CBC decrypt. IV defaults to the key (TTLock convention). */
export function aesDecrypt(cipher: Uint8Array, key: Uint8Array, iv: Uint8Array = key): Uint8Array {
  if (key.length !== 16) throw new Error('AES key must be 16 bytes');
  if (cipher.length % BLOCK !== 0) throw new Error('cipher length must be a multiple of 16');
  const ecb = new aesjs.AES(key);
  const out = new Uint8Array(cipher.length);
  let prev = iv.subarray(0, BLOCK);
  for (let off = 0; off < cipher.length; off += BLOCK) {
    const block = cipher.subarray(off, off + BLOCK);
    const dec = xorBlock(ecb.decrypt(block), prev);
    out.set(dec, off);
    prev = block;
  }
  return pkcs7Unpad(out);
}
