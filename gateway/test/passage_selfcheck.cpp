// Host self-check for parsePassageSpec + buildAddPassageMode (no Arduino needed):
//   (test/stub holds the ESP-IDF headers commands.cpp pulls in for nonces)
//   cd gateway && g++ -std=c++17 -Isrc/ttlock -Itest/stub test/passage_selfcheck.cpp \
//     src/ttlock/commands.cpp -o /tmp/passage && /tmp/passage
#include <cassert>
#include <cstdio>
#include "commands.h"
#include "constants.h"
using namespace ttlock;

int main() {
  // Off / absent → no windows, so setPassageMode sends only the clear.
  assert(parsePassageSpec("0").empty());
  assert(parsePassageSpec("").empty());

  // Legacy on/off payload still means all-day, every-day.
  auto legacy = parsePassageSpec("1");
  assert(legacy.size() == 1 && legacy[0].weekdays == 0x7f);
  // All-day is 00:00-00:00 (the app's encoding), not 00:00-23:59.
  assert(legacy[0].startH == 0 && legacy[0].startM == 0 && legacy[0].endH == 0 &&
         legacy[0].endM == 0);

  // The split-shift case: two windows on one lock.
  auto split = parsePassageSpec("7f:0600-1100;7f:1300-2000");
  assert(split.size() == 2);
  assert(split[0].weekdays == 0x7f && split[0].startH == 6 && split[0].startM == 0);
  assert(split[0].endH == 11 && split[0].endM == 0);
  assert(split[1].startH == 13 && split[1].endH == 20);

  // Weekday subset + a non-zero minute (Mon–Fri 08:30–17:45 → mask 0b0011111).
  auto wk = parsePassageSpec("1f:0830-1745");
  assert(wk.size() == 1 && wk[0].weekdays == 0x1f);
  assert(wk[0].startH == 8 && wk[0].startM == 30 && wk[0].endH == 17 && wk[0].endM == 45);

  // Junk is skipped, not half-applied — a garbled window must never widen access.
  auto mixed = parsePassageSpec("7f:0600-1100;nonsense;7f:9900-1000;;7f:1300-2000");
  assert(mixed.size() == 2 && mixed[0].startH == 6 && mixed[1].startH == 13);

  // Frame layout: [op=ADD][weekly][weekday][month][sH][sM][eH][eM] — one 7-byte
  // record after the operate byte, matching the QUERY records the lock returns.
  // REGRESSION GUARD: the weekday byte is ONE day 1–7, never a mask. We sent the
  // 0x7f mask here once; the lock ACKed it, stored "day 63" and never matched.
  Bytes f = buildAddPassageMode(3, 8, 30, 17, 45);
  assert(f.size() == 8);
  assert(f[0] == PassageModeOperate::ADD && f[1] == PassageModeType::WEEKLY);
  assert(f[2] == 3);
  // REGRESSION GUARD: the month byte is 0 for weekly (SDK default, demo never sets
  // it). We sent 1 once — ACKed, stored, never opened: 1 is January.
  assert(f[3] == 0);
  assert(f[4] == 8 && f[5] == 30 && f[6] == 17 && f[7] == 45);
  // Mask → one ADD per day: 0x7f is all seven, 0x1f is Mon–Fri, bit 6 alone is Sun.
  assert(passageDays(0x7f) == std::vector<uint8_t>({1, 2, 3, 4, 5, 6, 7}));
  assert(passageDays(0x1f) == std::vector<uint8_t>({1, 2, 3, 4, 5}));
  assert(passageDays(0x40) == std::vector<uint8_t>({7}));
  assert(passageDays(0).empty());

  // ── QUERY (op 1) ────────────────────────────────────────────────────────────
  assert(buildQueryPassageMode() == Bytes({PassageModeOperate::QUERY, 0}));
  assert(buildQueryPassageMode(2) == Bytes({PassageModeOperate::QUERY, 2}));
  // Page body: [cmd][status][battery][op][next] then 7-byte records. This is the
  // example response after the 0x7f-mask ADD: one weekly
  // record, "day" 63, month 1, 14:10–18:00 — decoding from data[2] instead read
  // it as type 68, day 1, 01:63–01:14.
  {
    Bytes body = {0x66, 0x01, 0x44, 0x01, 0x01, 1, 0x3f, 1, 14, 10, 18, 0};
    auto e = parsePassageEntries(body, PASSAGE_QUERY_RECORDS);
    assert(e.size() == 1);
    assert(e[0].type == 1 && e[0].weekOrDay == 0x3f && e[0].month == 1);
    assert(e[0].startH == 14 && e[0].startM == 10 && e[0].endH == 18 && e[0].endM == 0);
    assert(body[PASSAGE_QUERY_NEXT] == 1);  // another page to fetch
  }
  {
    Bytes body = {0x66, 0x01, 0x44, 0x01, 0xff,     // last page
                  1, 3, 1, 6, 0, 11, 0,             // weekly, Wed, 06:00-11:00
                  1, 7, 1, 13, 30, 20, 0};          // weekly, Sun, 13:30-20:00
    auto e = parsePassageEntries(body, PASSAGE_QUERY_RECORDS);
    assert(e.size() == 2);
    assert(e[0].weekOrDay == 3 && e[0].startH == 6 && e[0].endH == 11);
    assert(e[1].weekOrDay == 7 && e[1].startH == 13 && e[1].startM == 30);
    // A trailing partial record is DROPPED, never half-decoded into a real window.
    body.push_back(1);
    body.push_back(4);
    assert(parsePassageEntries(body, PASSAGE_QUERY_RECORDS).size() == 2);
    // No windows at all (passage off) decodes to nothing, not to garbage.
    assert(parsePassageEntries({0x66, 0x01, 0x44, 0x01, 0xff}, PASSAGE_QUERY_RECORDS).empty());
    assert(parsePassageEntries({}, PASSAGE_QUERY_RECORDS).empty());  // offset past the end
  }

  puts("passage selfcheck OK");
}
