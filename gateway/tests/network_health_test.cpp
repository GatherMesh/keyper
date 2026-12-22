// Run: c++ -std=c++17 gateway/tests/network_health_test.cpp -o /tmp/keyper-network-test && /tmp/keyper-network-test
#include "../src/network_health.h"
#include <cassert>
#include <initializer_list>

int main() {
  gw::NetworkHealth health;
  health.record(-1, 0);
  health.record(-1, 1000);
  assert(!health.takeRecovery(60000)); // enough time, too few failures
  health.record(-1, 2000);
  assert(!health.takeRecovery(59999));
  assert(health.takeRecovery(60000));
  assert(!health.takeRecovery(60001)); // consumed
  for (int i = 0; i < 3; ++i) health.record(-1, 61000 + i);
  assert(!health.takeRecovery(359999)); // cooldown
  assert(health.takeRecovery(360000));

  for (int response : {200, 401, 500}) {
    gw::NetworkHealth h;
    h.record(-1, 0); h.record(-1, 1); h.record(-1, 2);
    h.record(response, 60000);
    assert(!h.takeRecovery(60001));
    h.record(-1, 60002);
    assert(!h.takeRecovery(120002));
  }
  gw::NetworkHealth rollover;
  uint32_t start = UINT32_MAX - 30000;
  rollover.record(-1, start);
  rollover.record(-1, start + 1);
  rollover.record(-1, start + 2);
  assert(!rollover.takeRecovery(start + 59999));
  assert(rollover.takeRecovery(start + 60000));
}
