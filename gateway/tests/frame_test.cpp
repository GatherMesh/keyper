// Host test of framing and reassembly. Supply a deterministic stand-in for
// mbedTLS so no device or external library is required.
// c++ -std=c++17 tests/frame_test.cpp src/ttlock/frame.cpp -o /tmp/frame && /tmp/frame
#include "../src/ttlock/aes.h"
#include "../src/ttlock/frame.h"
#include <cassert>

namespace ttlock {
Bytes aesEncrypt(const Bytes& plain, const Bytes& key) {
  if (key.size() != 16) return {};
  Bytes result = plain;
  result.resize((plain.size() / 16 + 1) * 16, 0);
  return result;
}
Bytes aesDecrypt(const Bytes& data, const Bytes& key) {
  if (key.size() != 16) return {};
  Bytes result = data;
  while (!result.empty() && !result.back()) result.pop_back();
  return result;
}
}  // namespace ttlock

int main() {
  using namespace ttlock;
  const Bytes key(16, 1), body{0x41, 1, 2, 3};
  const auto valid = buildFrame({}, 0x41, body, key);
  assert(valid.size() == 29);
  assert(buildFrame({}, 0x41, body, {}).empty());
  assert(buildFrame({}, 0x41, Bytes(256), key).empty());
  for (size_t i = 0; i < valid.size(); ++i) {
    assert(!parseFrame(valid.data(), i, key).crcValid);
    FrameParser parser;
    assert(parser.push(valid.data(), i, key).empty());
    auto frames = parser.push(valid.data() + i, valid.size() - i, key);
    assert(frames.size() == 1 && frames[0].data == body && frames[0].crcValid);
  }
  auto corrupt = valid;
  corrupt.back() ^= 1;
  auto badLength = valid;
  badLength[11] = 15;
  auto overlapping = valid;
  overlapping[11] = 32;
  for (auto invalid : {corrupt, badLength, overlapping,
                       buildFrame({}, 0x41, {}, key), buildFrame({}, 0x41, {0x41}, key)}) {
    FrameParser parser;
    assert(parser.push(invalid.data(), invalid.size(), key).empty());
    auto frames = parser.push(valid.data(), valid.size(), key);
    assert(frames.size() == 1 && frames[0].data == body);
  }
  FrameParser parser;
  assert(parser.push(valid.data(), valid.size(), {}).empty());
}
