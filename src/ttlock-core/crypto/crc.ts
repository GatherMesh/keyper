// @ts-nocheck — vendored from the upstream ttlock-core module. This portable
// TTLock protocol core is type-checked in its source repo; keyper's stricter tsconfig
// (noUncheckedIndexedAccess, exactOptionalPropertyTypes) flags only style issues here.
// Suppressed to keep this a faithful copy that can be re-synced from upstream.

/**
 * CRC used by the TTLock frame trailer.
 *
 * The official SDK computes this in a native lib (`com.scaf.android.client.CodecUtils.crccompute`,
 * `libLockCore.so`). Reverse-engineering (kind3r/ttlock-sdk-js `dscrc_table.ts`) shows it is the
 * Dallas/Maxim 1-Wire CRC-8: reflected polynomial 0x8C (i.e. 0x31 reflected), init 0x00.
 *
 * Verified: a single input byte 0x01 yields 0x5E (94), matching dscrc_table[1] = 94.
 *
 * This is a pure, table-free implementation so it ports verbatim to C / ESP32.
 */
export function crc8Maxim(bytes: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] & 0xff;
    for (let bit = 0; bit < 8; bit++) {
      if (crc & 0x01) {
        crc = (crc >> 1) ^ 0x8c;
      } else {
        crc >>= 1;
      }
    }
  }
  return crc & 0xff;
}
