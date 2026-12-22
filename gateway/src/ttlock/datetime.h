#pragma once
// Lock-zone date encoding — port of src/ttlock-core/protocol/datetime.ts.
// The lock stores time as per-byte DECIMAL components: yy MM dd HH mm [ss].
// The backend supplies the site's UTC offset, including daylight saving.
#include <ctime>
#include "bytes.h"

namespace ttlock {

struct LockDateTime {
  int yy;  // year % 100  (2026 → 26)
  int MM;  // 1-12
  int dd;  // 1-31
  int HH;  // 0-23
  int mm;  // 0-59
  int ss;  // 0-59
};

inline LockDateTime epochToLDT(long long epoch, int utcOffsetMinutes) {
  time_t t = (time_t)(epoch + (long long)utcOffsetMinutes * 60);
  struct tm tmv;
  gmtime_r(&t, &tmv);
  return {tmv.tm_year % 100, tmv.tm_mon + 1, tmv.tm_mday, tmv.tm_hour, tmv.tm_min, tmv.tm_sec};
}

// 6 bytes: yy MM dd HH mm ss (unlock embedded time, time calibrate).
inline Bytes dateToBytes6(const LockDateTime& t) {
  return {(uint8_t)t.yy, (uint8_t)t.MM, (uint8_t)t.dd, (uint8_t)t.HH, (uint8_t)t.mm, (uint8_t)t.ss};
}

// 5 bytes: yy MM dd HH mm (validity windows).
inline Bytes dateToBytes5(const LockDateTime& t) {
  return {(uint8_t)t.yy, (uint8_t)t.MM, (uint8_t)t.dd, (uint8_t)t.HH, (uint8_t)t.mm};
}

// Matches the TS core defaults: permanent passcodes use a far-past start so they
// validate even if the lock clock is unsynced, and a far-future end.
static const LockDateTime FAR_PAST = {20, 1, 1, 0, 0, 0};        // 2020-01-01 00:00
static const LockDateTime FAR_FUTURE = {99, 12, 31, 23, 59, 59};  // 2099-12-31 23:59:59

}  // namespace ttlock
