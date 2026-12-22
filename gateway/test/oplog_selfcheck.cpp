// Host self-check for parseOperateLogPage (no Arduino needed):
//   (test/stub holds the ESP-IDF headers commands.cpp pulls in for nonces)
//   cd gateway && g++ -std=c++17 -Isrc/ttlock -Itest/stub test/oplog_selfcheck.cpp \
//     src/ttlock/commands.cpp -o /tmp/oplog && /tmp/oplog
#include <cassert>
#include <cstdio>
#include "commands.h"
using namespace ttlock;

int main() {
  // data = [cmdEcho][status][totalLen 2][next 2][entries…]
  Bytes d = {0x25, 0x01, 0x00, 0x20, 0x00, 0x07};
  // passcode unlock (type 4): len, type, 26-08-23 14:05:09, batt 87, [pwdLen=4]"1234"[newLen=0]
  Bytes e1 = {0, 4, 26, 8, 23, 14, 5, 9, 87, 4, '1', '2', '3', '4', 0};
  e1[0] = (uint8_t)(e1.size() - 1);
  // card unlock (type 17): len, type, date, batt, cardNo 4 bytes BE = 0x04E87390
  Bytes e2 = {0, 17, 26, 8, 23, 14, 6, 0, 86, 0x04, 0xE8, 0x73, 0x90};
  e2[0] = (uint8_t)(e2.size() - 1);
  // app unlock (type 1): len, type, date, batt, uid 4, recordId 4
  Bytes e3 = {0, 1, 26, 8, 23, 14, 7, 0, 86, 0, 0, 0, 42, 0, 0, 1, 0};
  e3[0] = (uint8_t)(e3.size() - 1);
  for (auto* e : {&e1, &e2, &e3}) d.insert(d.end(), e->begin(), e->end());

  OperateLogPage pg = parseOperateLogPage(d);
  assert(pg.nextSequence == 7);
  assert(pg.records.size() == 3);
  assert(pg.records[0].type == 4 && pg.records[0].who == "1234" && pg.records[0].battery == 87);
  assert(pg.records[0].at.yy == 26 && pg.records[0].at.HH == 14 && pg.records[0].at.ss == 9);
  assert(pg.records[1].who == "82342800");  // 0x04E87390
  assert(pg.records[2].who == "42" && pg.records[2].recordId == 256);
  // totalLen 0 → nothing
  assert(parseOperateLogPage({0x25, 1, 0, 0, 0xff, 0xff}).records.empty());
  puts("oplog selfcheck OK");
}
