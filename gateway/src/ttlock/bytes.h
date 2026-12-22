#pragma once
// Big-endian byte helpers — port of src/ttlock-core/protocol/bytes.ts.
#include <cstdint>
#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <vector>
#include <string>
#include <initializer_list>

namespace ttlock {

using Bytes = std::vector<uint8_t>;

inline Bytes u32be(uint32_t n) {
  return {(uint8_t)(n >> 24), (uint8_t)(n >> 16), (uint8_t)(n >> 8), (uint8_t)n};
}

inline uint32_t readU32be(const uint8_t* b, size_t off = 0) {
  return ((uint32_t)b[off] << 24) | ((uint32_t)b[off + 1] << 16) |
         ((uint32_t)b[off + 2] << 8) | (uint32_t)b[off + 3];
}

inline uint32_t readU32be(const Bytes& b, size_t off = 0) {
  return off + 4 <= b.size() ? readU32be(b.data(), off) : 0;
}

inline Bytes u16be(uint16_t n) { return {(uint8_t)(n >> 8), (uint8_t)n}; }

inline uint16_t readU16be(const uint8_t* b, size_t off = 0) {
  return (uint16_t)((b[off] << 8) | b[off + 1]);
}

inline uint16_t readU16be(const Bytes& b, size_t off = 0) {
  return off + 2 <= b.size() ? readU16be(b.data(), off) : 0;
}

// Append helpers. We build byte strings by explicit appending rather than
// concat(initializer_list<Bytes>{...}): a brace-list of std::vector TEMPORARIES
// miscompiles under the Xtensa GCC 8.4 toolchain (the last temporary's tail is
// read after it's clobbered), corrupting payloads. Appending is robust everywhere.
inline void appendBytes(Bytes& dst, const Bytes& src) {
  dst.insert(dst.end(), src.begin(), src.end());
}

inline void appendU32be(Bytes& b, uint32_t n) {
  b.push_back((uint8_t)(n >> 24));
  b.push_back((uint8_t)(n >> 16));
  b.push_back((uint8_t)(n >> 8));
  b.push_back((uint8_t)n);
}

inline void appendU16be(Bytes& b, uint16_t n) {
  b.push_back((uint8_t)(n >> 8));
  b.push_back((uint8_t)n);
}

// digits → ASCII bytes ('1' → 0x31), matching str.getBytes() in the SDK.
inline Bytes asciiDigits(const std::string& code) {
  return Bytes(code.begin(), code.end());
}

inline std::string toHex(const Bytes& b) {
  static const char* h = "0123456789abcdef";
  std::string s;
  s.reserve(b.size() * 2);
  for (uint8_t x : b) {
    s += h[x >> 4];
    s += h[x & 0x0f];
  }
  return s;
}

// Numeric card string → big-endian bytes: 4 bytes if ≤10 digits, else 8 (matches cardNumberBytes
// in protocol/bytes.ts).
inline Bytes cardNumberBytes(const std::string& card) {
  if (card.size() > 10) {
    uint64_t v = strtoull(card.c_str(), nullptr, 10);
    Bytes out(8);
    for (int i = 7; i >= 0; i--) {
      out[i] = (uint8_t)(v & 0xff);
      v >>= 8;
    }
    return out;
  }
  return u32be((uint32_t)strtoul(card.c_str(), nullptr, 10));
}

// Big-endian bytes → decimal card-number string.
inline std::string bytesToCardNumber(const uint8_t* b, size_t len) {
  uint64_t v = 0;
  for (size_t i = 0; i < len; i++) v = v * 256 + b[i];
  char buf[24];
  snprintf(buf, sizeof(buf), "%llu", (unsigned long long)v);
  return std::string(buf);
}

inline Bytes fromHex(const std::string& hex) {
  auto hv = [](char c) -> int {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
  };
  Bytes out;
  int hi = -1;
  for (char c : hex) {
    int v = hv(c);
    if (v < 0) continue;
    if (hi < 0) {
      hi = v;
    } else {
      out.push_back((uint8_t)((hi << 4) | v));
      hi = -1;
    }
  }
  return out;
}

}  // namespace ttlock
