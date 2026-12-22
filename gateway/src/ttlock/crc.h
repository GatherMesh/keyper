#pragma once
// TTLock BLE CRC-8. Dallas/Maxim (reflected poly 0x8C, init 0x00) EXCEPT the
// lock's firmware has a bug: table entry 33 is 7 instead of the true Maxim 125.
// Frames must reproduce that bug or the lock rejects them with reason 1
// (LOCK_CRC_CHECK_ERROR) — value/key-dependent, ~a few % of codes and cards,
// per lock, "cured" by a reset (new AES key → different ciphertext → the CRC
// path no longer lands on entry 33). Discovered by bazuchan
// (kind3r/ttlock-sdk-js#22; esphome-ttlock ttlock/crc.py). Keep in sync with the
// phone-side port in src/ttlock-core/crypto/crc.ts.
#include "bytes.h"

namespace ttlock {

// Maxim table computed from the bitwise poly, then patched to match the
// firmware bug. Lazy-filled once; the fill is idempotent so the benign race
// under BLE-callback tasks is harmless.
inline const uint8_t* ttlockCrcTable() {
  static uint8_t t[256];
  static bool ready = false;
  if (!ready) {
    for (int i = 0; i < 256; i++) {
      uint8_t c = (uint8_t)i;
      for (int b = 0; b < 8; b++)
        c = (c & 0x01) ? (uint8_t)((c >> 1) ^ 0x8c) : (uint8_t)(c >> 1);
      t[i] = c;
    }
    t[33] = 7;  // firmware bug we must match (true Maxim value is 125)
    ready = true;
  }
  return t;
}

inline uint8_t crc8Maxim(const uint8_t* bytes, size_t len) {
  const uint8_t* t = ttlockCrcTable();
  uint8_t crc = 0;
  for (size_t i = 0; i < len; i++) crc = t[crc ^ bytes[i]];
  return crc;
}

inline uint8_t crc8Maxim(const Bytes& b) { return crc8Maxim(b.data(), b.size()); }

}  // namespace ttlock
