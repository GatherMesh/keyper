#include "aes.h"

#include <cstring>

#include "mbedtls/aes.h"

namespace ttlock {

static constexpr size_t BLOCK = 16;

// NOTE: this path deliberately avoids std::vector insert / range-construct and
// builds buffers with plain indexed writes. The Xtensa GCC 8.4 toolchain
// miscompiles vector::insert(end, count, value) here — for an 11-byte input it
// wrote the pad bytes starting mid-buffer, corrupting the last data bytes and so
// the ciphertext. Indexed fills are robust.

Bytes aesEncrypt(const Bytes& plain, const Bytes& key) {
  if (key.size() != 16) return {};

  // PKCS#7 pad: pre-fill the whole buffer with the pad value, then overwrite the
  // data region. Guarantees data bytes are intact and pad bytes are correct.
  const size_t padLen = BLOCK - (plain.size() % BLOCK);  // 1..16
  const size_t total = plain.size() + padLen;
  Bytes padded(total, (uint8_t)padLen);
  for (size_t i = 0; i < plain.size(); i++) padded[i] = plain[i];

  Bytes out(total, 0);
  uint8_t iv[BLOCK];
  memcpy(iv, key.data(), BLOCK);  // IV = key; mbedtls mutates iv in place, so copy it

  mbedtls_aes_context ctx;
  mbedtls_aes_init(&ctx);
  const bool ok = mbedtls_aes_setkey_enc(&ctx, key.data(), 128) == 0 &&
                  mbedtls_aes_crypt_cbc(&ctx, MBEDTLS_AES_ENCRYPT, total, iv,
                                        padded.data(), out.data()) == 0;
  mbedtls_aes_free(&ctx);
  if (!ok) return {};
  return out;
}

Bytes aesDecrypt(const Bytes& cipher, const Bytes& key) {
  if (key.size() != 16 || cipher.empty() || cipher.size() % BLOCK != 0) return {};

  Bytes out(cipher.size(), 0);
  uint8_t iv[BLOCK];
  memcpy(iv, key.data(), BLOCK);

  mbedtls_aes_context ctx;
  mbedtls_aes_init(&ctx);
  const bool ok = mbedtls_aes_setkey_dec(&ctx, key.data(), 128) == 0 &&
                  mbedtls_aes_crypt_cbc(&ctx, MBEDTLS_AES_DECRYPT, cipher.size(), iv,
                                        cipher.data(), out.data()) == 0;
  mbedtls_aes_free(&ctx);
  if (!ok) return {};

  // PKCS#7 unpad via resize (no sub-vector construction).
  uint8_t pad = out.back();
  if (pad == 0 || pad > BLOCK) return {};
  for (size_t i = 1; i <= pad; ++i)
    if (out[out.size() - i] != pad) return {};
  out.resize(out.size() - pad);
  return out;
}

}  // namespace ttlock
