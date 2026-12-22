#include "commands.h"

#include <esp_system.h>
#include <esp_random.h>

#include <algorithm>  // min, for the param spec parser
#include <cstdio>     // sscanf, for the passage-mode spec parser
#include <cstdlib>    // strtol

#include "constants.h"

#if __has_include("pairing.local.h")
#include "pairing.local.h"
#endif

namespace ttlock {

// (psFromLock + unlockKey) mod 2^32 — same math as unlock.
static uint32_t unlockSum(uint32_t a, uint32_t b) { return (uint32_t)(a + b); }

// ── Init / become-admin ───────────────────────────────────────────────────────
// Provision locally for authorised pairing builds only.
Bytes defaultAesKey() {
#ifdef KEYPER_PAIRING_BYTES
  constexpr uint8_t bytes[] = {KEYPER_PAIRING_BYTES};
  static_assert(sizeof(bytes) == 16, "Expected 16 pairing bytes");
  return Bytes(bytes, bytes + sizeof(bytes));
#else
  return {};
#endif
}

Bytes sciener() { return {0x53, 0x43, 0x49, 0x45, 0x4e, 0x45, 0x52}; }  // "SCIENER"

Bytes buildGetAesKey() { return sciener(); }

Bytes buildAddAdmin(uint32_t adminPs, uint32_t unlockKey) {
  Bytes b;
  appendU32be(b, adminPs);
  appendU32be(b, unlockKey);
  appendBytes(b, sciener());
  return b;
}

Bytes buildSearchFeature() { return {}; }

Bytes buildOperateFinished() { return {}; }

uint32_t randomU32() { return esp_random() & 0x7fffffff; }

Bytes buildCheckAdmin(uint32_t adminPs, uint32_t lockFlagPos, uint32_t uid) {
  Bytes b;
  appendU32be(b, adminPs);
  b.push_back((uint8_t)((lockFlagPos >> 16) & 0xff));
  b.push_back((uint8_t)((lockFlagPos >> 8) & 0xff));
  b.push_back((uint8_t)(lockFlagPos & 0xff));
  appendU32be(b, uid);
  return b;
}

Bytes buildCheckRandom(uint32_t challenge, uint32_t unlockKey) {
  Bytes b;
  appendU32be(b, unlockSum(challenge, unlockKey));
  return b;
}

Bytes buildCheckUserTime(const LockDateTime& start, const LockDateTime& end, uint32_t uid,
                         uint32_t lockFlagPos) {
  Bytes b;
  appendBytes(b, dateToBytes5(start));
  appendBytes(b, dateToBytes5(end));
  b.push_back((uint8_t)((lockFlagPos >> 16) & 0xff));
  b.push_back((uint8_t)((lockFlagPos >> 8) & 0xff));
  b.push_back((uint8_t)(lockFlagPos & 0xff));
  appendU32be(b, uid);
  return b;
}

Bytes buildUnlock(uint32_t psFromLock, uint32_t unlockKey, uint32_t unixSec,
                  const LockDateTime& now) {
  Bytes b;
  appendU32be(b, unlockSum(psFromLock, unlockKey));
  appendU32be(b, unixSec);
  appendBytes(b, dateToBytes6(now));
  b.push_back(0);  // floor count = 0 (non-lift lock)
  return b;
}

Bytes buildTimeCalibrate(const LockDateTime& now) { return dateToBytes6(now); }

uint32_t parseAdminChallenge(const Bytes& payload) { return readU32be(payload, 0); }

static uint8_t pwdTypeByte(PasscodeType type) {
  switch (type) {
    case PasscodeType::Period: return KeyboardPwdType::PERIOD;
    case PasscodeType::Count: return KeyboardPwdType::COUNT;
    case PasscodeType::Cyclic: return KeyboardPwdType::CYCLIC;
    default: return KeyboardPwdType::PERMANENT;
  }
}

Bytes buildAddPasscode(const std::string& code, PasscodeType type,
                       const LockDateTime& start, const LockDateTime& end) {
  Bytes codeBytes = asciiDigits(code);
  uint8_t typeByte = pwdTypeByte(type);
  Bytes b;
  b.push_back(PwdOperateType::ADD);
  b.push_back(typeByte);
  b.push_back((uint8_t)codeBytes.size());
  appendBytes(b, codeBytes);
  appendBytes(b, dateToBytes5(start));
  if (type == PasscodeType::Period) appendBytes(b, dateToBytes5(end));
  return b;
}

Bytes buildDeletePasscode(const std::string& code, PasscodeType type) {
  Bytes codeBytes = asciiDigits(code);
  uint8_t typeByte = pwdTypeByte(type);
  Bytes b;
  b.push_back(PwdOperateType::REMOVE_ONE);
  b.push_back(typeByte);
  b.push_back((uint8_t)codeBytes.size());
  appendBytes(b, codeBytes);
  return b;
}

Bytes buildClearPasscodes() { return {PwdOperateType::CLEAR}; }

Bytes buildGetPasscodes(uint16_t sequence) {
  Bytes b;
  appendU16be(b, sequence);
  return b;
}

PasscodePage parsePasscodePage(const Bytes& data) {
  // Layout matches kind3r's GetKeyboardPasswordsCommand (its commandData = our data[2..]),
  // for a PWD_LIST (0x07) response. Our decrypted frame (data = [cmdEcho][status][...]):
  //   data[2..3]=totalLen  data[4..5]=sequence (0xffff = last page)  data[6..]=entries
  //   entry: [reserved][type][newPwdLen][newPwd][pwdLen][pwd][start 5]
  //          (+5 end date if type COUNT/PERIOD; +2 if CYCLIC)
  PasscodePage pg;
  if (data.size() < 6) return pg;
  pg.nextSequence = readU16be(data, 4);
  size_t i = 6;
  while (i + 3 <= data.size()) {
    uint8_t type = data[i + 1];
    uint8_t newLen = data[i + 2];
    i += 3;
    if (i + newLen > data.size()) break;
    i += newLen;  // skip the "new passcode" field (set only on a pending modify)
    if (i >= data.size()) break;
    uint8_t pwdLen = data[i++];
    if (i + pwdLen > data.size()) break;
    std::string code(data.begin() + i, data.begin() + i + pwdLen);
    i += pwdLen;
    if (i + 5 > data.size()) break;  // start date
    i += 5;
    if (type == KeyboardPwdType::COUNT || type == KeyboardPwdType::PERIOD) {
      if (i + 5 > data.size()) break;  // end date
      // A period code ending in 2099 is one of OUR "permanent" codes — true
      // type-1 records don't enumerate, so addPermanentPasscode writes them as
      // period-to-2099. Surface them as permanent again.
      if (type == KeyboardPwdType::PERIOD && data[i] >= 99) type = KeyboardPwdType::PERMANENT;
      i += 5;
    } else if (type == KeyboardPwdType::CYCLIC) {
      i += 2;
    }
    PasscodeEntry e;
    e.type = type;
    e.code = code;
    pg.codes.push_back(e);
  }
  return pg;
}

// ── Operation log ─────────────────────────────────────────────────────────────
Bytes buildGetOperateLog(uint16_t sequence) {
  Bytes b;
  appendU16be(b, sequence);
  return b;
}

OperateLogPage parseOperateLogPage(const Bytes& data) {
  // bArr in CommandUtil_V3.parseOperateLog == our data[2..]: [totalLen 2][next 2][entries].
  OperateLogPage pg;
  if (data.size() < 6 || readU16be(data, 2) == 0) return pg;
  pg.nextSequence = readU16be(data, 4);
  size_t i = 6;
  while (i + 9 <= data.size()) {
    const size_t len = data[i];
    const size_t end = i + 1 + len;
    if (end > data.size() || len < 8) break;
    OperateRecord r;
    r.type = data[i + 1];
    r.at = {data[i + 2], data[i + 3], data[i + 4], data[i + 5], data[i + 6], data[i + 7]};
    r.battery = data[i + 8];
    const size_t p = i + 9;  // type-specific payload
    switch (r.type) {
      case 1: case 26: case 28: case 41: case 52: case 75: case 76: case 77: case 37:
        if (p + 8 <= end) {
          r.who = std::to_string(readU32be(data, p));  // app uid
          r.recordId = readU32be(data, p + 4);
        }
        break;
      case 4: case 5: case 6: case 7: case 9: case 10: case 11: case 12: case 13:
      case 34: case 38: case 78: case 92: case 93:
        if (p < end && p + 1 + data[p] <= end)  // [pwdLen][pwd ASCII]…
          r.who.assign(data.begin() + p + 1, data.begin() + p + 1 + data[p]);
        break;
      case 15: case 17: case 18: case 25: case 35: case 39: case 51: case 74: case 80: case 91:
      case 57: case 58: case 61: case 62: {
        uint64_t v = 0;  // card number: every remaining byte, big-endian
        for (size_t k = p; k < end; k++) v = (v << 8) | data[k];
        r.who = std::to_string((unsigned long long)v);
        break;
      }
      case 20: case 21: case 22: case 23: case 33: case 40: case 79:
      case 67: case 68: case 69: case 70: case 71: case 72: case 81:
      case 83: case 84: case 85: case 86: case 87: case 88: case 89: {
        uint64_t v = 0;  // fingerprint / face / palm number: 6 bytes BE
        for (size_t k = p; k < p + 6 && k < end; k++) v = (v << 8) | data[k];
        r.who = std::to_string((unsigned long long)v);
        break;
      }
      default:
        break;  // system events (reboot, lock, door sensor…): no subject
    }
    pg.records.push_back(r);
    i = end;
  }
  return pg;
}

// ── IC cards ──────────────────────────────────────────────────────────────────
Bytes buildICEnterAddMode() { return {ICOperate::ADD}; }

Bytes buildAddICByNumber(const std::string& card, const LockDateTime& start, const LockDateTime& end) {
  Bytes b;
  b.push_back(ICOperate::ADD);
  appendBytes(b, cardNumberBytes(card));
  appendBytes(b, dateToBytes5(start));
  appendBytes(b, dateToBytes5(end));
  return b;
}

Bytes buildDeleteIC(const std::string& card) {
  Bytes b;
  b.push_back(ICOperate::DELETE);
  appendBytes(b, cardNumberBytes(card));
  return b;
}

Bytes buildClearIC() { return {ICOperate::CLEAR}; }

Bytes buildSearchIC(uint16_t sequence) {
  Bytes b;
  b.push_back(ICOperate::SEARCH);
  appendU16be(b, sequence);
  return b;
}

// ── Cyclic (weekly) windows ───────────────────────────────────────────────────
Bytes buildAddICCyclic(const std::string& card, uint8_t weekDay, uint16_t startMin,
                       uint16_t endMin) {
  Bytes no = cardNumberBytes(card);
  Bytes b;
  b.push_back(CyclicOperate::ADD);
  b.push_back(CyclicUserType::IC);
  b.push_back((uint8_t)no.size());
  appendBytes(b, no);
  b.push_back(1);  // entry index — the SDK sends 1 for every entry
  b.push_back(weekDay);
  b.push_back(0);
  b.push_back((uint8_t)(startMin / 60));
  b.push_back((uint8_t)(startMin % 60));
  b.push_back((uint8_t)(endMin / 60));
  b.push_back((uint8_t)(endMin % 60));
  return b;
}

Bytes buildClearICCyclic(const std::string& card) {
  Bytes no = cardNumberBytes(card);
  Bytes b;
  b.push_back(CyclicOperate::CLEAR);
  b.push_back(CyclicUserType::IC);
  b.push_back((uint8_t)no.size());
  appendBytes(b, no);
  return b;
}

ICResponse parseICResponse(const Bytes& data) {
  ICResponse r;
  r.status = data.size() > 4 ? data[4] : (data.size() > 1 ? data[1] : 0);
  if (r.status == ICStatus::ADD_SUCCESS && data.size() > 5) {
    r.cardNumber = bytesToCardNumber(data.data() + 5, data.size() - 5);
  }
  return r;
}

ICListPage parseICListPage(const Bytes& data) {
  // BEST-EFFORT layout (verify against the raw dump from listICCards):
  //   [0]=cmdEcho [1]=status [2]=battery [3]=op(=SEARCH) [4..5]=sequence(BE) [6..]=entries
  //   each entry: [cardNo 4 BE][start 5][end 5] = 14 bytes
  ICListPage pg;
  if (data.size() < 6) return pg;
  pg.nextSequence = (uint16_t)((data[4] << 8) | data[5]);
  for (size_t off = 6; off + 14 <= data.size(); off += 14) {
    pg.cards.push_back(bytesToCardNumber(data.data() + off, 4));
  }
  return pg;
}

// ── Lock settings ─────────────────────────────────────────────────────────────
Bytes buildSetAutoLock(uint16_t seconds) {
  return {AutoLockOperate::MODIFY, (uint8_t)((seconds >> 8) & 0xff), (uint8_t)(seconds & 0xff)};
}

Bytes buildAddPassageMode(uint8_t weekday, uint8_t startH, uint8_t startM, uint8_t endH,
                          uint8_t endM) {
  // weekday is ONE day number 1 (Mon) … 7 (Sun), not a bitmask. The SDK sends one
  // ADD per selected day (BluetoothImpl walks the weekday JSON array, one frame per
  // element — same record shape as its WiFi power-saving schedule, e.java 1786).
  // We used to put the 0x7f "all days" mask here: the lock ACKed it and stored
  // day 63, which never matches a real weekday, so the window was silently dead.
  return {PassageModeOperate::ADD, PassageModeType::WEEKLY, weekday,
          PASSAGE_MONTH_WEEKLY,  // 0 for weekly — see constants.h
          startH, startM, endH, endM};
}

std::vector<uint8_t> passageDays(uint8_t mask) {
  std::vector<uint8_t> days;
  for (uint8_t d = 1; d <= 7; d++)
    if (mask & (1 << (d - 1))) days.push_back(d);
  return days;
}

std::vector<PassageWindow> parsePassageSpec(const std::string& spec) {
  std::vector<PassageWindow> out;
  if (spec.empty() || spec == "0") return out;
  if (spec == "1") {  // legacy on/off payload — all day, every day (00:00-00:00)
    out.push_back({PASSAGE_ALL_WEEK, 0, 0, 0, 0});
    return out;
  }
  for (size_t i = 0; i <= spec.size();) {
    size_t sep = spec.find(';', i);
    if (sep == std::string::npos) sep = spec.size();
    unsigned mask = 0, sh = 0, sm = 0, eh = 0, em = 0;
    // %2u is the fixed-width HHMM split; anything that doesn't match in full is a
    // malformed window and is skipped rather than silently half-applied.
    if (sscanf(spec.substr(i, sep - i).c_str(), "%x:%2u%2u-%2u%2u", &mask, &sh, &sm, &eh, &em) == 5 &&
        mask <= 0x7f && sh < 24 && sm < 60 && eh < 24 && em < 60)
      out.push_back({(uint8_t)mask, (uint8_t)sh, (uint8_t)sm, (uint8_t)eh, (uint8_t)em});
    i = sep + 1;
  }
  return out;
}

Bytes buildClearPassageMode() { return {PassageModeOperate::CLEAR}; }

Bytes buildQueryPassageMode(uint8_t sequence) {
  return {PassageModeOperate::QUERY, sequence};
}

std::vector<PassageEntry> parsePassageEntries(const Bytes& data, size_t offset) {
  std::vector<PassageEntry> out;
  if (offset > data.size()) return out;
  // Whole records only: a trailing remainder means our offset (or the envelope)
  // is wrong, and half a window decoded as a real one would be worse than none.
  for (size_t i = offset; i + 7 <= data.size(); i += 7)
    out.push_back({data[i], data[i + 1], data[i + 2], data[i + 3], data[i + 4], data[i + 5],
                   data[i + 6]});
  return out;
}

Bytes buildSetSound(uint8_t volume) {
  if (volume > 5) volume = 5;
  if (volume == 0) return {0x02, 0x00};  // off (mute)
  return {0x02, 0x01, volume, 0x00};     // [set][on][level][0]
}

Bytes buildSetSwitch(const std::string& spec) {
  // [op=2][changeMask 4 BE][values 4 BE] — NOT one word per switch. Only the bits
  // set in changeMask are touched, so naming just these leaves every other feature
  // bit (tamper alert, double-check, …) exactly as the lock has it.
  static constexpr uint32_t kBits[] = {ConfigBit::PRIVACY_LOCK, ConfigBit::RESET_BUTTON,
                                       ConfigBit::PASSAGE_MODE_AUTO_UNLOCK};
  uint32_t mask = 0, values = 0;
  for (size_t i = 0; i < spec.size() && i < sizeof(kBits) / sizeof(kBits[0]); i++) {
    mask |= kBits[i];  // present in the payload = this op owns the bit
    if (spec[i] == '1') values |= kBits[i];
  }
  Bytes b;
  b.push_back(Operate::MODIFY);
  appendU32be(b, mask);
  appendU32be(b, values);
  return b;
}

Bytes buildSetLampTime(uint16_t seconds) {
  // LAMP (0x67): [op=2][seconds 2 BE]. How long the keypad backlight stays lit
  // after it wakes — it does NOT change how readily the keypad wakes.
  Bytes b;
  b.push_back(Operate::MODIFY);
  b.push_back((uint8_t)(seconds >> 8));
  b.push_back((uint8_t)(seconds & 0xff));
  return b;
}

Bytes buildSetSensitivity(uint8_t level) {
  // SENSITIVITY_MANAGE (0x80): [op=2][level]. Higher = the keypad triggers on a
  // lighter touch. The usable range is lock-firmware specific.
  return {Operate::MODIFY, level};
}

Bytes buildSetParam(uint16_t paramId, const Bytes& value) {
  // PARAMETER_MANAGE (0x91): [op=2][id 2 BE][value…].
  Bytes b;
  b.push_back(Operate::MODIFY);
  b.push_back((uint8_t)(paramId >> 8));
  b.push_back((uint8_t)(paramId & 0xff));
  appendBytes(b, value);
  return b;
}

bool parseParamSpec(const std::string& spec, uint16_t& paramId, Bytes& value) {
  // "id:b0[,b1…]" in decimal, e.g. advertising interval 2.5s → "4:25".
  const size_t colon = spec.find(':');
  if (colon == std::string::npos || colon == 0) return false;
  char* end = nullptr;
  const long id = strtol(spec.c_str(), &end, 10);
  if (end != spec.c_str() + colon || id < 0 || id > 0xffff) return false;

  Bytes bytes;
  size_t i = colon + 1;
  if (i >= spec.size()) return false;
  while (i <= spec.size()) {
    const size_t sep = std::min(spec.find(',', i), spec.size());
    if (sep == i) return false;  // empty field — reject rather than send a short frame
    const long byte = strtol(spec.substr(i, sep - i).c_str(), &end, 10);
    if (*end != '\0' || byte < 0 || byte > 0xff) return false;
    bytes.push_back((uint8_t)byte);
    i = sep + 1;
  }
  if (bytes.empty() || bytes.size() > 16) return false;
  paramId = (uint16_t)id;
  value = bytes;
  return true;
}

}  // namespace ttlock
