// Host self-check for the lock-setting frame builders (no Arduino needed):
//   (test/stub holds the ESP-IDF headers commands.cpp pulls in for nonces)
//   cd gateway && g++ -std=c++17 -Isrc/ttlock -Itest/stub test/settings_selfcheck.cpp \
//     src/ttlock/commands.cpp -o /tmp/settings && /tmp/settings
#include <cassert>
#include <cstdio>
#include <string>
#include "commands.h"
#include "constants.h"
using namespace ttlock;

int main() {
  // ── SWITCH (0x68) ───────────────────────────────────────────────────────────
  // [op=2][changeMask 4 BE][values 4 BE]. The mask names privacy + reset ONLY, so
  // every other feature bit on the lock is left untouched. Regression guard: this
  // used to send `privacyLock ? 1 : 0` as the mask, i.e. privacy-on actually
  // cleared TAMPER_ALERT (bit 1) and reset-button-on sent an empty mask (no-op).
  auto maskOf = [](const Bytes& f) {
    return (uint32_t)f[1] << 24 | (uint32_t)f[2] << 16 | (uint32_t)f[3] << 8 | f[4];
  };
  auto valuesOf = [](const Bytes& f) {
    return (uint32_t)f[5] << 24 | (uint32_t)f[6] << 16 | (uint32_t)f[7] << 8 | f[8];
  };

  const uint32_t kMask = ConfigBit::PRIVACY_LOCK | ConfigBit::RESET_BUTTON;  // 6
  for (int i = 0; i < 4; i++) {
    const bool privacy = i & 1, reset = i & 2;
    Bytes f = buildSetSwitch(std::string(privacy ? "1" : "0") + (reset ? "1" : "0"));
    assert(f.size() == 9);
    assert(f[0] == Operate::MODIFY);
    // Mask is constant across all four combinations — both switches ride one frame.
    assert(maskOf(f) == kMask);
    assert(valuesOf(f) == ((privacy ? ConfigBit::PRIVACY_LOCK : 0u) |
                           (reset ? ConfigBit::RESET_BUTTON : 0u)));
    // A value bit must never escape the change mask, or we'd claim to set a bit
    // the lock was told not to touch.
    assert((valuesOf(f) & ~kMask) == 0);
  }
  // The old encoding is genuinely gone: privacy-only must not put bit 1 in the mask.
  assert(maskOf(buildSetSwitch("10")) == 6);

  // Passage-mode auto-unlock is a THIRD switch on the same frame (ConfigBit 32).
  const uint32_t kMask3 = kMask | ConfigBit::PASSAGE_MODE_AUTO_UNLOCK;  // 38
  for (int i = 0; i < 8; i++) {
    const bool privacy = i & 1, reset = i & 2, autoUnlock = i & 4;
    Bytes f = buildSetSwitch(std::string(privacy ? "1" : "0") + (reset ? "1" : "0") +
                             (autoUnlock ? "1" : "0"));
    assert(maskOf(f) == kMask3);
    assert(valuesOf(f) == ((privacy ? ConfigBit::PRIVACY_LOCK : 0u) |
                           (reset ? ConfigBit::RESET_BUTTON : 0u) |
                           (autoUnlock ? ConfigBit::PASSAGE_MODE_AUTO_UNLOCK : 0u)));
    assert((valuesOf(f) & ~kMask3) == 0);
  }

  // THE compatibility guard: a legacy 2-char payload (queued by a backend that
  // predates auto-unlock) must leave bit 32 out of the mask entirely. Masking it
  // would silently switch auto-unlock OFF on every privacy/reset write.
  assert((maskOf(buildSetSwitch("00")) & ConfigBit::PASSAGE_MODE_AUTO_UNLOCK) == 0);
  assert((maskOf(buildSetSwitch("11")) & ConfigBit::PASSAGE_MODE_AUTO_UNLOCK) == 0);
  // A garbled/empty payload touches nothing rather than clearing every switch.
  assert(maskOf(buildSetSwitch("")) == 0 && valuesOf(buildSetSwitch("")) == 0);
  // Trailing junk beyond the known switches is ignored, not mapped onto a bit.
  assert(maskOf(buildSetSwitch("111xyz")) == kMask3);

  // ── LAMP (0x67) ─────────────────────────────────────────────────────────────
  // [op=2][seconds 2 BE].
  Bytes lamp = buildSetLampTime(300);
  assert(lamp.size() == 3 && lamp[0] == Operate::MODIFY);
  assert(lamp[1] == 0x01 && lamp[2] == 0x2c);
  assert(buildSetLampTime(5) == Bytes({Operate::MODIFY, 0x00, 0x05}));

  // ── SENSITIVITY_MANAGE (0x80) ───────────────────────────────────────────────
  assert(buildSetSensitivity(7) == Bytes({Operate::MODIFY, 7}));

  // ── PARAMETER_MANAGE (0x91) ─────────────────────────────────────────────────
  // [op=2][id 2 BE][value…].
  Bytes p = buildSetParam(Param::ADVERTISING_INTERVAL, {25});
  assert(p == Bytes({Operate::MODIFY, 0x00, 0x04, 25}));

  // Spec parsing: "id:b0[,b1…]", decimal. 2.5s advertising = 25 tenths.
  uint16_t id = 0;
  Bytes val;
  assert(parseParamSpec("4:25", id, val));
  assert(id == Param::ADVERTISING_INTERVAL && val == Bytes({25}));

  // Multi-byte values (the unauthorized-attempt alarm takes four).
  assert(parseParamSpec("3:5,1,0,30", id, val));
  assert(id == 3 && val == Bytes({5, 1, 0, 30}));
  // SDK CommandUtil_V3.setUnauthorizedAttemptAlarm: count, modes, uint16 BE seconds.
  assert(parseParamSpec("3:5,7,1,44", id, val));
  assert(buildSetParam(id, val) == Bytes({2, 0, 3, 5, 7, 1, 44})); // all methods, 5 minutes
  assert(parseParamSpec("3:50,7,3,132", id, val));
  assert(buildSetParam(id, val) == Bytes({2, 0, 3, 50, 7, 3, 132})); // 15 minutes
  assert(parseParamSpec("3:0,0,0,0", id, val));
  assert(buildSetParam(id, val) == Bytes({2, 0, 3, 0, 0, 0, 0})); // empty mode mask = off

  // Byte values are 0..255 and ids fit 16 bits.
  assert(parseParamSpec("4:0", id, val) && val == Bytes({0}));
  assert(parseParamSpec("65535:255", id, val) && id == 65535 && val == Bytes({255}));

  // Junk is REJECTED, never half-parsed — a short or wrong-valued parameter frame
  // is one the lock would act on regardless.
  assert(!parseParamSpec("4:256", id, val));   // byte overflow
  assert(!parseParamSpec("65536:1", id, val)); // id overflow
  assert(!parseParamSpec("4:-1", id, val));    // negative byte
  assert(!parseParamSpec("4:", id, val));      // no value
  assert(!parseParamSpec("4", id, val));       // no separator
  assert(!parseParamSpec(":25", id, val));     // no id
  assert(!parseParamSpec("", id, val));
  assert(!parseParamSpec("4:1,,2", id, val));  // empty field
  assert(!parseParamSpec("4:1,", id, val));    // trailing separator
  assert(!parseParamSpec("4:2a", id, val));    // trailing junk in a byte
  assert(!parseParamSpec("4a:2", id, val));    // trailing junk in the id

  puts("settings selfcheck OK");
}
