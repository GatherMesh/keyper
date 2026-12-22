#pragma once
// AES-128-CBC with PKCS#7 padding, IV = key (TTLock convention) — port of
// src/ttlock-core/crypto/aes.ts onto mbedTLS (hardware-accelerated on ESP32).
#include "bytes.h"

namespace ttlock {

Bytes aesEncrypt(const Bytes& plain, const Bytes& key);   // IV defaults to key
Bytes aesDecrypt(const Bytes& cipher, const Bytes& key);  // IV defaults to key

}  // namespace ttlock
