#pragma once
// High-level lock orchestration — admin passcode subset of the TTLock class in
// src/ttlock-core/lock.ts. Each op is request/response (single in-flight): we send
// one frame and await the next response frame, reassembled by FrameParser.
//
// Admin flow (decompiled-SDK order, NOTHING between the steps):
//   CHECK_ADMIN (challenge) -> CHECK_RANDOM (authorise) -> MANAGE_KEYBOARD_PASSWORD
#include <functional>
#include <string>
#include <vector>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#include "commands.h"
#include "frame.h"
#include "transport.h"

namespace ttlock {

// The "core credentials" the gateway holds for one lock (from LockData).
struct Credentials {
  Bytes aesKey;          // 16 bytes (fromHex of LockData.aesKey)
  uint32_t adminPs = 0;  // LockData.adminPs
  uint32_t unlockKey = 0;// LockData.unlockKey
  LockVersion version;   // LockData.version
};

struct OpResult {
  bool success = false;
  std::string error;
  // The lock's response status byte when a frame came back (Resp::FAILED = 0 is a
  // definitive rejection — the backend parks the op instead of retrying).
  // -1 = no status (timeout / transport error), so retrying may still help.
  int code = -1;
};

// One weekly (cyclic) window on a credential: weekDay 1 (Mon) … 7 (Sun),
// times as minutes from midnight in the lock's local wall clock.
struct CyclicEntry {
  uint8_t weekDay = 0;
  uint16_t startMin = 0;
  uint16_t endMin = 0;
};

// The admin credentials produced by adopting (initialising) a factory lock.
struct InitResult {
  std::string aesKeyHex;   // 32 hex chars (the per-lock key)
  uint32_t adminPs = 0;    // admin passcode
  uint32_t unlockKey = 0;  // unlock key
  LockVersion version;     // version tuple the lock reported during GET_AES_KEY
  std::string features;    // hex feature bitmask (best-effort; may be empty)
};

class TTLock {
 public:
  TTLock(BleTransport& transport, const Credentials& creds);
  ~TTLock();

  bool connect();
  void disconnect();

  // Adopt a factory-reset V3 lock: GET_AES_KEY → ADD_ADMIN → SEARCH_FEATURE →
  // OPERATE_FINISHED (commit). Runs under the default AES key, swapping to the
  // per-lock key the lock returns. On success `out` holds the new credentials.
  bool initLock(InitResult& out, std::string& err);

  // Remote unlock — the CONTROL path (CHECK_USER_TIME → UNLOCK), opening the door.
  // `unixSec` is real UTC epoch seconds; `now` is the lock's local wall clock for
  // the embedded operation-log timestamp.
  OpResult unlock(uint32_t unixSec, const LockDateTime& now);

  // Read the lock's battery level (0-100%). TTLock has no standalone battery
  // command — the electric quantity rides at decrypted offset 2 of operation/list
  // responses — so we issue a read-only IC-card SEARCH (lists cards, mutates
  // nothing) and read the battery byte from its response. `pctOut` set on success.
  OpResult readBattery(int& pctOut);
  // Read capabilities using the existing admin credentials; never re-initialise.
  OpResult readFeatures(std::string& features);

  // Calibrate the lock's clock (TIME_CALIBRATE, 0x43). `now` is the lock's local
  // wall clock (already TZ-shifted). Requires the admin handshake. We piggyback
  // this on the battery sweep so the fleet's clocks stay honest without drift.
  OpResult syncTime(const LockDateTime& now);

  // Calibrate the clock via the ADMINLESS control path (CHECK_USER_TIME →
  // TIME_CALIBRATE), once per connection — mirrors the phone app's
  // calibrateViaUserTime, which it runs before EVERY period passcode add: a
  // freshly-adopted lock's clock is factory garbage, and window validation on
  // the lock depends on it. Later calls in the same session are free no-ops.
  OpResult ensureClockOnce(const LockDateTime& now);

  // Add a permanent passcode (valid from far-past to far-future).
  OpResult addPermanentPasscode(const std::string& code);
  // Add a passcode with an explicit validity window.
  OpResult addPasscode(const std::string& code, PasscodeType type,
                       const LockDateTime& start, const LockDateTime& end);
  // Delete one passcode by value.
  OpResult deletePasscode(const std::string& code, PasscodeType type = PasscodeType::Permanent);
  // Clear every passcode on the lock.
  OpResult clearPasscodes();
  // List passcodes on the lock (paginated) into `out`. Fails — rather than
  // returning an empty list — on admin/transport/status errors, so a flaky read
  // is retried by the backend instead of being recorded as "no codes on the
  // lock".
  OpResult listPasscodes(std::vector<PasscodeEntry>& out);

  // ── Operation log ───────────────────────────────────────────────────────────
  // Read access/operation records off the lock into `out`. newOnly=true asks only
  // for records not yet handed out (the lock advances its own cursor), so each
  // call is "everything since the last read". Same failure semantics as
  // listPasscodes.
  // `more` (optional) is set when the per-call page cap stopped the walk before the
  // lock ran out of unread records — the caller should pull again.
  OpResult readOperateLog(std::vector<OperateRecord>& out, bool newOnly = true,
                          bool* more = nullptr);

  // ── IC cards ────────────────────────────────────────────────────────────────
  // Enroll a card by having the user PRESENT it to the lock. Prints a prompt when the lock is ready
  // for the swipe; blocks up to timeoutMs. On success, cardNumberOut holds the enrolled card number.
  OpResult addICCardBySwipe(std::string& cardNumberOut, uint32_t timeoutMs = 30000);
  // Add a KNOWN card by number without presenting it (bulk provisioning). Default
  // window is permanent; a cyclic card passes its real validity bounds instead
  // (the SDK adds cyclic cards with their dates, then the weekly entries).
  OpResult addICCardByNumber(const std::string& card, const LockDateTime& start = FAR_PAST,
                             const LockDateTime& end = FAR_FUTURE);
  // Replace a card's weekly (cyclic) windows: clear them, then add one entry per
  // weekday — the same clear-then-add sequence the SDK runs after a cyclic add.
  OpResult setICCardCycle(const std::string& card, const std::vector<CyclicEntry>& entries);
  // Delete one card by number.
  OpResult deleteICCard(const std::string& card);
  // Delete every card on the lock.
  OpResult clearICCards();
  // List all card numbers on the lock (paginated) into `out`. Same failure
  // semantics as listPasscodes.
  OpResult listICCards(std::vector<std::string>& out);

  // ── Settings ──────────────────────────────────────────────────────────────
  // Behaviour toggles, each run under the admin handshake like any management op.
  // Set the auto-lock delay in seconds (0 disables auto-lock).
  OpResult setAutoLock(uint16_t seconds);
  // Turn passage mode (keep-unlocked) on (all-day, every-day) or off (clear).
  OpResult setPassageMode(const std::string& spec);
  // Read the lock's passage windows back (CONFIGURE_PASSAGE_MODE op 1, every
  // page). `rawHex` receives each page's body verbatim, space-separated.
  OpResult readPassageMode(std::vector<PassageEntry>& out, std::string& rawHex);
  // Set the lock's sound volume: 0 mutes, 1–5 select a loudness level.
  OpResult setSound(uint8_t volume);
  // Set the privacy-lock and reset-button switches (the lock takes both at once).
  OpResult setSwitches(const std::string& spec);
  // Set how long the keypad backlight stays lit, in seconds.
  OpResult setLampTime(uint16_t seconds);
  // Set the touch-keypad sensitivity level (higher = lighter touch wakes it).
  OpResult setSensitivity(uint8_t level);
  // Write one PARAMETER_MANAGE parameter, from a "id:b0[,b1…]" spec.
  OpResult setParam(const std::string& spec);

 private:
  // CHECK_ADMIN -> CHECK_RANDOM. Must run immediately before each management op.
  // Retries the pair once in-session before giving up (see the .cpp).
  bool beginAdmin(std::string& err);
  bool tryBeginAdmin(std::string& err);
  // Send one frame, block until the response frame arrives (or timeout).
  bool send(uint8_t command, const Bytes& plaintext, ParsedFrame& out, uint32_t timeoutMs = 6000);
  // Send one frame, then keep receiving frames until isDone(frame) (for multi-notification flows
  // like IC enrollment). onFrame sees every intermediate frame.
  bool sendUntil(uint8_t command, const Bytes& plaintext,
                 const std::function<bool(const ParsedFrame&)>& isDone,
                 const std::function<void(const ParsedFrame&)>& onFrame, ParsedFrame& out,
                 uint32_t timeoutMs);

  // Discard every queued frame and any half-received one. Called before each write
  // so a LATE response to an earlier command can never be read as this one's.
  void flushInbox();
  // Pop the oldest queued frame, waiting until `deadline` (a millis() value).
  bool nextFrame(ParsedFrame& out, uint32_t deadline);
  // Swap the AES key mid-session (adoption): the notify task decrypts with it, so
  // this is done under inboxMx_ together with a parser/queue flush.
  void setAesKey(const Bytes& key, const LockVersion& version);

  BleTransport& transport_;
  Credentials creds_;
  FrameParser parser_;

  // Received frames, oldest first. A QUEUE, not a single slot: the lock answers one
  // request with several notifications and two frames can land back-to-back, so a
  // single-slot handoff silently dropped one and the request then timed out.
  // Filled on the NimBLE notify task, drained by send(); inboxMx_ also guards
  // parser_ and creds_.aesKey, which that task touches.
  SemaphoreHandle_t inboxMx_ = nullptr;
  std::vector<ParsedFrame> inbox_;
  // Whether ensureClockOnce has already calibrated this connection's lock.
  bool clockCalibrated_ = false;
  // Battery % lifted from the last CHECK_RANDOM response (payload[0]); -1 = none
  // seen yet. read_battery reads this instead of a dedicated (unreliable) probe.
  int lastBattery_ = -1;
};

}  // namespace ttlock
