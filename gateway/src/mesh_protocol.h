#pragma once
#include <algorithm>
#include <cstdint>
#include <cstddef>
#include <cstring>

namespace gw::mesh {
// The two supported ESP targets are little endian. Keep even authenticated
// frames within the ESP-NOW v1 limit. Never accept arbitrary HTTP paths.
constexpr const char* paths[] = {"/gateway-config", "/jobs", "/jobs/report", "/jobs/renew", "/gateway-logs"};
constexpr uint16_t maxBody = 16384;
constexpr uint16_t chunk = 200;
enum Kind : uint8_t { Hello = 1, Ready, Request, RequestAck, Response, ResponseAck, Wake, Probe, Pong };

struct Frame {
  uint64_t session, challenge;
  uint32_t epoch;
  uint16_t total, offset;
  int16_t status;
  uint8_t route;
  Kind kind;
  uint8_t data[chunk];
  uint8_t tag[16];
};
// Never transmit compiler-added tail padding across Xtensa / RISC-V.
constexpr size_t wireSize = offsetof(Frame, tag) + sizeof(Frame::tag);
static_assert(wireSize == 244);

// A wake is only a hint to poll. Check freshness after peer authentication.
// Relay UTC microseconds make retries idempotent without changing the frame.
inline bool acceptWake(const Frame& f, uint32_t now, uint64_t& last) {
  if (f.kind != Wake || f.total || f.offset || f.session <= last || now < 1609459200)
    return false;
  const auto sent = f.session / 1000000;
  if (sent + 10 < now || sent > now + 10) return false;
  last = f.session;
  return true;
}

inline bool sameExchange(const Frame& a, const Frame& b) {
  return a.route == b.route && a.session == b.session && a.challenge == b.challenge;
}

// Stop-and-wait. A retransmission can only cause a repeat acknowledgement,
// never a duplicate append. Empty bodies (GET and HTTP errors) use one frame.
enum class Part { Reject, Duplicate, More, Done };
template<class Buffer>
Part append(const Frame& f, Buffer& buffer) {
  if (f.total > maxBody || f.offset % chunk || (f.offset && f.offset >= f.total))
    return Part::Reject;
  if (f.offset < buffer.length()) return Part::Duplicate;
  if (f.offset != buffer.length()) return Part::Reject;
  if (!f.offset && !buffer.reserve(f.total)) return Part::Reject;
  const auto n = std::min<uint16_t>(chunk, f.total - f.offset);
  if (n && !buffer.concat(f.data, n)) return Part::Reject;
  return buffer.length() == f.total ? Part::Done : Part::More;
}
}  // namespace gw::mesh
