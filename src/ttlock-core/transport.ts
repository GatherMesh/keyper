// @ts-nocheck — vendored from the upstream ttlock-core module. This portable
// TTLock protocol core is type-checked in its source repo; keyper's stricter tsconfig
// (noUncheckedIndexedAccess, exactOptionalPropertyTypes) flags only style issues here.
// Suppressed to keep this a faithful copy that can be re-synced from upstream.

/**
 * Platform abstraction boundary for the portable core.
 *
 * `BleTransport` is implemented per host (Capacitor BLE, Web Bluetooth, a Node noble adapter, or a
 * mock for tests). `Crypto` lets a host swap the AES implementation (WebCrypto / native) — the
 * default `defaultCrypto` uses ../crypto/aes. Keeping both behind interfaces is what makes the
 * protocol layer portable to ESP32 (where BleTransport ↔ the GATT server and Crypto ↔ mbedTLS).
 */
import { aesEncrypt, aesDecrypt } from './crypto/aes';

export interface BleTransport {
  /** Connect + discover service 0x1910, subscribe to fff4 notifications. */
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Write a full command frame to fff2 (adapter handles 20-byte MTU chunking). */
  write(frame: Uint8Array): Promise<void>;
  /** Register a callback for raw notification chunks arriving on fff4. */
  onNotify(cb: (chunk: Uint8Array) => void): void;
}

export interface Crypto {
  aesEncrypt(plain: Uint8Array, key: Uint8Array): Uint8Array;
  aesDecrypt(cipher: Uint8Array, key: Uint8Array): Uint8Array;
}

export const defaultCrypto: Crypto = {
  aesEncrypt: (plain, key) => aesEncrypt(plain, key),
  aesDecrypt: (cipher, key) => aesDecrypt(cipher, key),
};
