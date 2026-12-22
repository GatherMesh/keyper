#pragma once
// Plaintext payload builders for admin passcode management — port of the relevant
// parts of src/ttlock-core/protocol/commands.ts.
#include <string>

#include "bytes.h"
#include "datetime.h"

namespace ttlock {

// Mirrors KeyboardPwdType (constants.h). We only ADD Permanent/Period, but a
// DELETE must name the type of the record it targets, and a hidden/stale record
// on the lock can be any of the four — the ensure heal sweeps them all.
enum class PasscodeType { Permanent, Period, Count, Cyclic };

// ── Init / become-admin (port of ttlock-core lock.ts initLock) ────────────────
// The 16-byte default AES key used for GET_AES_KEY before the per-lock key exists.
Bytes defaultAesKey();
// ASCII "SCIENER" — magic echo carried by GET_AES_KEY / ADD_ADMIN.
Bytes sciener();
// GET_AES_KEY (0x19): payload is "SCIENER"; the decrypted response payload IS the
// new 16-byte per-lock key (and its header carries the lock's real version).
Bytes buildGetAesKey();
// ADD_ADMIN (0x56): adminPs(4 BE) + unlockKey(4 BE) + "SCIENER" = 15 bytes.
Bytes buildAddAdmin(uint32_t adminPs, uint32_t unlockKey);
// SEARCH_DEVICE_FEATURE (0x01): empty payload; response payload is a feature bitmask.
Bytes buildSearchFeature();
// OPERATE_FINISHED (0x57): empty payload — commits the init transaction (without it
// the lock rolls the just-added admin back on disconnect).
Bytes buildOperateFinished();
// Random positive u32 for adminPs / unlockKey.
uint32_t randomU32();

// CHECK_ADMIN (0x41): adminPs(4 BE) + lockFlagPos(3 BE) + uid(4 BE) = 11 bytes.
Bytes buildCheckAdmin(uint32_t adminPs, uint32_t lockFlagPos = 0, uint32_t uid = 0);

// CHECK_RANDOM (0x30): 4-byte BE (adminChallenge + unlockKey) — authorises the session.
Bytes buildCheckRandom(uint32_t challenge, uint32_t unlockKey);

// CHECK_USER_TIME (0x55): start(5) + end(5) + lockFlagPos(3 BE) + uid(4 BE) = 17 bytes.
// The CONTROL-path auth (NOT the admin handshake): the lock validates the window
// against its own clock and returns a 4-byte per-session challenge (psFromLock) in
// the response payload, which authorises the UNLOCK/LOCK that follows.
Bytes buildCheckUserTime(const LockDateTime& start, const LockDateTime& end, uint32_t uid = 0,
                         uint32_t lockFlagPos = 0);

// UNLOCK (0x47): sum(4 BE) + unixSec(4 BE) + yyMMddHHmmss(6) + floorCount(1) = 15 bytes,
// where sum = (psFromLock + unlockKey) mod 2^32. psFromLock is the challenge from the
// preceding CHECK_USER_TIME; unixSec is real UTC epoch seconds; `now` is the lock's
// local wall clock (already TZ-shifted) for the embedded operation-log timestamp.
Bytes buildUnlock(uint32_t psFromLock, uint32_t unlockKey, uint32_t unixSec,
                  const LockDateTime& now);

// TIME_CALIBRATE (0x43): yyMMddHHmmss (6 bytes) — sets the lock's wall clock.
// `now` is the lock's local time (already TZ-shifted, like the unlock timestamp).
// Runs under the admin handshake like any management op.
Bytes buildTimeCalibrate(const LockDateTime& now);

// The 4-byte admin challenge from the CHECK_ADMIN response payload.
uint32_t parseAdminChallenge(const Bytes& payload);

// MANAGE_KEYBOARD_PASSWORD (0x03) add:
//   permanent: [op=2][type=1][len][code...][start 5]
//   period:    [op=2][type=3][len][code...][start 5][end 5]
Bytes buildAddPasscode(const std::string& code, PasscodeType type,
                       const LockDateTime& start, const LockDateTime& end);

// Delete one passcode: [op=3][type][len][code...].
Bytes buildDeletePasscode(const std::string& code, PasscodeType type);

// Clear all passcodes: [op=1].
Bytes buildClearPasscodes();

// List passcodes — PWD_LIST (0x07, kind3r COMM_PWD_LIST). Request is just [sequence 2 BE].
// NOT GET_VALID_KEYBOARD_PASSWORD (0x04) — that is a different, single-code check; the
// lock answers 0x04 with an empty/irrelevant payload and the list parses as zero codes.
Bytes buildGetPasscodes(uint16_t sequence);

struct PasscodeEntry {
  uint8_t type = 0;  // KeyboardPwdType: 1 permanent, 2 count, 3 period, 4 cyclic
  std::string code;
};
// One page of a passcode list. Layout matches kind3r's GetKeyboardPasswordsCommand
// (ttlock-sdk-js).
struct PasscodePage {
  std::vector<PasscodeEntry> codes;
  uint16_t nextSequence = 0;
};
PasscodePage parsePasscodePage(const Bytes& data);

// ── Operation log — GET_OPERATE_LOG (0x25) ───────────────────────────────────
// Request is [sequence 2 BE]: 0 = walk every record from the start, 0xffff = only
// records the lock hasn't handed out yet (the lock keeps that cursor itself —
// SDK OperateLogType.NEW). Response mirrors PWD_LIST: data[2..3]=totalLen (0 =
// nothing), data[4..5]=next sequence, entries from data[6] (see parseOperateLogPage).
Bytes buildGetOperateLog(uint16_t sequence);

// One record off the lock. Layout from CommandUtil_V3.parseOperateLog (decompiled SDK):
//   [len][recordType][yy MM dd HH mm ss][battery][type-specific…]  (len excludes itself)
// `who` is the credential that drove it: passcode text, card number, fingerprint
// number, or app uid — whatever the record type carries. Empty when unknown.
struct OperateRecord {
  uint8_t type = 0;          // LogOperate.OPERATE_TYPE_* (1 app unlock, 4 passcode, 17 card, 20 fingerprint…)
  LockDateTime at{};         // the lock's wall clock
  uint8_t battery = 0;
  std::string who;
  uint32_t recordId = 0;     // only on app/gateway records (types 1,26,28,41,52,75-77,37)
};
struct OperateLogPage {
  std::vector<OperateRecord> records;
  uint16_t nextSequence = 0;
};
OperateLogPage parseOperateLogPage(const Bytes& data);

// ── IC cards — IC_MANAGE (0x05) ───────────────────────────────────────────────
// Enter swipe-add mode (the user then presents a card to the lock): [op=2].
Bytes buildICEnterAddMode();
// Add a KNOWN card number with a validity window, no swipe: [op=2][cardNo 4/8 BE][start 5][end 5].
Bytes buildAddICByNumber(const std::string& card, const LockDateTime& start, const LockDateTime& end);
// Delete one card: [op=3][cardNo 4/8 BE].
Bytes buildDeleteIC(const std::string& card);
// Clear all cards: [op=4].
Bytes buildClearIC();
// List cards, paginated: [op=1][sequence 2 BE]. Start at sequence 0.
Bytes buildSearchIC(uint16_t sequence);

// IC enroll response: status byte at decrypted-data offset 4; on ADD_SUCCESS the card number
// follows (big-endian). (decompiled b(Command,bArr); matches parseICResponse in commands.ts.)
struct ICResponse {
  uint8_t status = 0;
  std::string cardNumber;  // set only on ADD_SUCCESS
};
ICResponse parseICResponse(const Bytes& data);

// One page of a SEARCH (list) result. Layout is BEST-EFFORT (not in the hardware-verified TS core)
// and is used by TTLock::listICCards.
struct ICListPage {
  std::vector<std::string> cards;
  uint16_t nextSequence = 0;
};
ICListPage parseICListPage(const Bytes& data);

// ── Cyclic (weekly) windows — CYCLIC / COMM_LOOP_CMD (0x70) ───────────────────
// A cyclic IC card is added normally (IC_MANAGE, with its overall validity
// window) and then given one weekly entry per weekday. Layouts from the
// decompiled SDK (CommandUtil_V3.addIcCyclicDate / clearICCyclicPeriod):
//   add:   [op=2][userType=2][len][cardNo 4/8 BE][index=1][weekDay][0][startH][startM][endH][endM]
//   clear: [op=4][userType=2][len][cardNo 4/8 BE]
// weekDay is 1 (Mon) … 7 (Sun); times are the lock's local wall clock. The SDK
// always clears before re-adding entries, and so do we (TTLock::setICCardCycle).
Bytes buildAddICCyclic(const std::string& card, uint8_t weekDay, uint16_t startMin,
                       uint16_t endMin);
Bytes buildClearICCyclic(const std::string& card);

// ── Lock settings ─────────────────────────────────────────────────────────────
// Behaviour toggles, each an admin op like passcode/IC management. Layouts from
// the decompiled SDK (api/e.java); see src/ttlock-core/protocol/commands.ts.

// AUTO_LOCK_MANAGE (0x36) set: [op=2][seconds 2 BE]. 0 seconds disables auto-lock.
Bytes buildSetAutoLock(uint16_t seconds);

// CONFIGURE_PASSAGE_MODE (0x66) add one keep-unlocked window:
//   [op=2][weekly][weekday][month=0][startH][startM][endH][endM].
// `weekday` is ONE day, 1 (Mon) … 7 (Sun) — the lock holds a record per day, so a
// multi-day window is several ADDs (see passageDays). All-day is 00:00–00:00.
Bytes buildAddPassageMode(uint8_t weekday, uint8_t startH, uint8_t startM, uint8_t endH,
                          uint8_t endM);
// Expand a spec bitmask (bit 0 = Mon … bit 6 = Sun) into the day numbers to ADD.
std::vector<uint8_t> passageDays(uint8_t mask);

// One parsed passage window from a `set_passage_mode` spec.
struct PassageWindow {
  uint8_t weekdays;
  uint8_t startH, startM, endH, endM;
};
// Parse the op payload the backend sends: ";"-separated "mask:HHMM-HHMM" windows,
// e.g. "7f:0600-1100;7f:1300-2000". "0"/"" yields none (= clear passage mode);
// the legacy "1" yields the single all-day window. Malformed windows are skipped.
std::vector<PassageWindow> parsePassageSpec(const std::string& spec);
// CONFIGURE_PASSAGE_MODE (0x66) clear every passage window (turn passage off): [op=4].
Bytes buildClearPassageMode();

// CONFIGURE_PASSAGE_MODE (0x66) read the windows back off the lock: [op=1][seq].
// The diagnostic twin of the ADD path — what the LOCK holds, not what we sent.
Bytes buildQueryPassageMode(uint8_t sequence = 0);

// One window as the lock reports it. The QUERY response body is
// [cmd][status][battery][op=1][next][records…] — 7-byte records
// [type][weekOrDay][month][startH][startM][endH][endM] from data[5]; `next` is
// the sequence to query for the following page, 0xff on the last one
// (BluetoothImpl.f walks it with i += 7; kind3r PassageModeCommand agrees).
constexpr size_t PASSAGE_QUERY_NEXT = 4;
constexpr size_t PASSAGE_QUERY_RECORDS = 5;
struct PassageEntry {
  uint8_t type;      // 1 = weekly, 2 = monthly
  uint8_t weekOrDay; // weekday 1 (Mon) … 7 (Sun) (weekly) or day-of-month (monthly)
  uint8_t month;
  uint8_t startH, startM, endH, endM;
};
// Decode one QUERY page into whole 7-byte records, skipping `offset` leading
// bytes (PASSAGE_QUERY_RECORDS). A trailing partial record is dropped, not guessed.
std::vector<PassageEntry> parsePassageEntries(const Bytes& data, size_t offset);

// AUDIO_MANAGE (0x62) set volume: off → [op=2][0]; level 1–5 → [op=2][1][level][0].
Bytes buildSetSound(uint8_t volume);

// SWITCH (0x68) set feature switches: [op=2][changeMask 4 BE][values 4 BE], both
// words over the ConfigBit flags (constants.h). Only the masked bits change, so
// the lock's other feature bits are left alone.
//
// `spec` is the op payload, one char per switch, '1'/'0':
//   [0] privacy lock  [1] reset button  [2] passage-mode auto-unlock (OPTIONAL)
// A switch is masked only when its char is PRESENT, which is what keeps a legacy
// 2-char payload (queued before auto-unlock shipped) from silently clearing the
// auto-unlock bit. Switches sharing a char position share one frame, so a caller
// must always supply every earlier position.
Bytes buildSetSwitch(const std::string& spec);

// LAMP (0x67) keypad backlight on-duration: [op=2][seconds 2 BE]. This is how long
// the light stays on once lit, NOT the touch threshold that wakes the keypad —
// that's buildSetSensitivity.
Bytes buildSetLampTime(uint16_t seconds);

// SENSITIVITY_MANAGE (0x80) touch-keypad sensitivity: [op=2][level]. Higher =
// lighter touch required. Range is firmware-specific, so the level is passed
// through unclamped for tuning against real hardware (feature bit 52).
Bytes buildSetSensitivity(uint8_t level);

// PARAMETER_MANAGE (0x91) generic parameter write: [op=2][id 2 BE][value…].
// See the Param namespace (constants.h) for the known ids.
Bytes buildSetParam(uint16_t paramId, const Bytes& value);
// Parse the op payload the backend sends for set_param: "id:b0[,b1…]", decimal,
// e.g. "4:25" = advertising interval 2.5s. False on anything malformed — a
// half-parsed parameter write is a frame the lock would misinterpret.
bool parseParamSpec(const std::string& spec, uint16_t& paramId, Bytes& value);

}  // namespace ttlock
