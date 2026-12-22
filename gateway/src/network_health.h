#pragma once
#include <cstdint>

namespace gw {
// Any HTTP response proves transport works, including authentication/server errors.
// A backend outage can also fail transport: limit radio resets to once per 5 min.
class NetworkHealth {
 public:
  void record(int code, uint32_t now) {
    if (code > 0) {
      failures = 0;
    } else {
      if (failures == 0) firstFailure = now;
      if (failures < 3) ++failures;
    }
  }

  bool takeRecovery(uint32_t now) {
    if (failures < 3 || uint32_t(now - firstFailure) < 60000 ||
        (recovered && uint32_t(now - lastRecovery) < 300000)) return false;
    failures = 0;
    recovered = true;
    lastRecovery = now;
    return true;
  }

 private:
  uint8_t failures = 0;
  uint32_t firstFailure = 0;
  uint32_t lastRecovery = 0;
  bool recovered = false;
};
}  // namespace gw
