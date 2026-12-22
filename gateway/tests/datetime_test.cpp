// Run: c++ -std=c++17 gateway/tests/datetime_test.cpp -o /tmp/keyper-datetime-test && /tmp/keyper-datetime-test
#include "../src/ttlock/datetime.h"
#include <cassert>

int main() {
  using namespace ttlock;
  // Sydney spring transition: 01:59 jumps to 03:00 on 4 October 2026.
  auto before = epochToLDT(1791043140, 600);
  auto after = epochToLDT(1791043200, 660);
  assert(before.MM == 10 && before.dd == 4 && before.HH == 1 && before.mm == 59);
  assert(after.dd == 4 && after.HH == 3 && after.mm == 0);
  // UTC must remain zero; negative and fractional offsets cross dates correctly.
  auto utc = epochToLDT(1791043200, 0);
  assert(utc.dd == 3 && utc.HH == 16);
  auto west = epochToLDT(1791043200, -300);
  assert(west.HH == 11);
  auto fractional = epochToLDT(1791043200, 345);
  assert(fractional.HH == 21 && fractional.mm == 45);
}
