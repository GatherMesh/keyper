#include "lock.h"

#include <Arduino.h>

#include "constants.h"
#include "gwlog.h"

namespace ttlock {

// V3 replies echo the command in the decrypted body. The outer opcode
// alone cannot acknowledge an operation.
static bool frameMatches(const ParsedFrame& f, uint8_t command) {
  return f.crcValid && f.hasResponseCode && f.data.size() >= 2 && f.data[0] == command;
}

TTLock::TTLock(BleTransport& transport, const Credentials& creds)
    : transport_(transport), creds_(creds) {
  inboxMx_ = xSemaphoreCreateMutex();
}

// One TTLock is constructed per job, so the handle MUST be released — the old
// code leaked its semaphore on every job until the heap ran dry.
TTLock::~TTLock() {
  transport_.disconnect();  // detach the notification sink even on early return
  if (inboxMx_) vSemaphoreDelete(inboxMx_);
}

bool TTLock::connect() {
  // Feed every notification chunk through the parser and queue whole frames for
  // send(). Runs on the NimBLE host task, so parser_ + creds_.aesKey are touched
  // under inboxMx_ (the Arduino task flushes both between requests).
  if (!inboxMx_) return false;
  transport_.onNotify([this](const uint8_t* data, size_t len) {
    xSemaphoreTake(inboxMx_, portMAX_DELAY);
    auto frames = parser_.push(data, len, creds_.aesKey);
    // A stalled consumer must not let unsolicited notifications exhaust RAM.
    for (auto& f : frames) {
      if (inbox_.size() >= 8) break;
      inbox_.push_back(std::move(f));
    }
    xSemaphoreGive(inboxMx_);
  });
  flushInbox();
  clockCalibrated_ = false;  // new connection — the lock may have been reset since
  return transport_.connect();
}

void TTLock::disconnect() { transport_.disconnect(); }

void TTLock::flushInbox() {
  xSemaphoreTake(inboxMx_, portMAX_DELAY);
  inbox_.clear();
  parser_.reset();
  xSemaphoreGive(inboxMx_);
}

void TTLock::setAesKey(const Bytes& key, const LockVersion& version) {
  xSemaphoreTake(inboxMx_, portMAX_DELAY);
  creds_.aesKey = key;
  creds_.version = version;
  inbox_.clear();
  parser_.reset();
  xSemaphoreGive(inboxMx_);
}

bool TTLock::nextFrame(ParsedFrame& out, uint32_t deadline) {
  while (static_cast<int32_t>(deadline - millis()) > 0) {
    xSemaphoreTake(inboxMx_, portMAX_DELAY);
    const bool got = !inbox_.empty();
    if (got) {
      out = inbox_.front();
      inbox_.erase(inbox_.begin());
    }
    xSemaphoreGive(inboxMx_);
    if (got) return true;
    delay(5);  // lock round-trips are ~300ms+; 5ms of polling latency is free
  }
  return false;
}

// Both serial and uploaded diagnostics must exclude decrypted frame bodies.
// These can contain the lock key, admin credentials, PINs and access records.
static void traceTx(uint8_t command) {
  if (gw::bleTxLog) gw::Log.printf("[tx] cmd=0x%02x\n", command);
}
static void traceRx(const ParsedFrame& f) {
  if (!gw::bleTxLog) return;
  gw::Log.printf("[rx] echo=0x%02x status=0x%02x crc=%d\n",
                 f.data.empty() ? 0 : f.data[0], f.hasResponseCode ? f.responseCode : 0xff,
                 f.crcValid);
}

bool TTLock::send(uint8_t command, const Bytes& plaintext, ParsedFrame& out, uint32_t timeoutMs) {
  Bytes frame = buildFrame(creds_.version, command, plaintext, creds_.aesKey);
  if (frame.empty()) return false;
  traceTx(command);
  // Drop anything still queued (or half-received) from an EARLIER command before
  // writing. Without this, a late response to a command that already timed out is
  // read as the answer to this one — and since every management op opens with its
  // own CHECK_ADMIN, one timeout used to poison the whole session with a stale
  // challenge, surfacing as "admin random check failed (status 0)".
  flushInbox();
  if (!transport_.write(frame)) {
    gw::Log.printf("[tx] cmd=0x%02x write failed\n", command);
    return false;
  }
  // Await the response to THIS command. A flaky link can deliver a duplicate or
  // out-of-order notification; accepting the first frame blindly would mis-read it
  // as the response (e.g. a non-challenge frame parsed as the admin challenge ->
  // "random check failed"). The lock echoes the request opcode in the DECRYPTED
  // body (data[0]) — NOT the envelope's header command byte, which responses fill
  // with something else — so match on that, discarding strays until the deadline.
  const uint32_t deadline = millis() + timeoutMs;
  ParsedFrame f;
  while (nextFrame(f, deadline)) {
    if (!frameMatches(f, command)) {
      gw::Log.printf("[rx] cmd=0x%02x ignoring stray (hdr=0x%02x echo=0x%02x status=0x%02x crc=%d)\n",
                    command, f.command, f.data.empty() ? 0 : f.data[0],
                    f.hasResponseCode ? f.responseCode : 0, f.crcValid);
      continue;
    }
    traceRx(f);
    out = f;
    return true;
  }
  gw::Log.printf("[rx] cmd=0x%02x timed out\n", command);
  return false;
}

bool TTLock::sendUntil(uint8_t command, const Bytes& plaintext,
                       const std::function<bool(const ParsedFrame&)>& isDone,
                       const std::function<void(const ParsedFrame&)>& onFrame, ParsedFrame& out,
                       uint32_t timeoutMs) {
  Bytes frame = buildFrame(creds_.version, command, plaintext, creds_.aesKey);
  if (frame.empty()) return false;
  traceTx(command);
  flushInbox();
  if (!transport_.write(frame)) {
    gw::Log.printf("[tx] cmd=0x%02x write failed\n", command);
    return false;
  }
  const uint32_t deadline = millis() + timeoutMs;
  ParsedFrame f;
  while (nextFrame(f, deadline)) {
    if (!frameMatches(f, command)) {
      gw::Log.printf("[rx] cmd=0x%02x ignoring stray (hdr=0x%02x echo=0x%02x status=0x%02x crc=%d)\n",
                    command, f.command, f.data.empty() ? 0 : f.data[0],
                    f.hasResponseCode ? f.responseCode : 0, f.crcValid);
      continue;
    }
    traceRx(f);
    if (onFrame) onFrame(f);
    if (isDone(f)) {
      out = f;
      return true;
    }
  }
  gw::Log.printf("[rx] cmd=0x%02x timed out\n", command);
  return false;
}

// The handshake is idempotent — the lock mints a fresh challenge each time — and
// its failures are dominated by transport flakiness on a radio shared with WiFi.
// Retrying here costs ~1s; failing the op costs a whole re-claim cycle plus its
// backoff (30s..10min), which is why "eventually succeeds" took so long.
bool TTLock::beginAdmin(std::string& err) {
  // 3 attempts: fleet logs show the first CHECK_RANDOM after connect is rejected
  // (status 0) ~25% of the time and occasionally twice in a row — the lock seems
  // to mint a dud challenge while still waking. Each retry costs ~1s; a failed op
  // costs a re-claim cycle plus the job backoff.
  for (int attempt = 1;; attempt++) {
    if (tryBeginAdmin(err)) return true;
    if (attempt >= 3 || !transport_.isConnected()) return false;
    gw::Log.printf("[admin] handshake failed (%s) - retry %d\n", err.c_str(), attempt);
    delay(150 * attempt);
  }
}

bool TTLock::tryBeginAdmin(std::string& err) {
  ParsedFrame r;
  if (!send(Cmd::CHECK_ADMIN, buildCheckAdmin(creds_.adminPs), r)) {
    err = "CHECK_ADMIN timed out";
    return false;
  }
  if (r.hasResponseCode && r.responseCode != Resp::SUCCESS) {
    err = "admin auth failed (status " + std::to_string(r.responseCode) + ")";
    return false;
  }
  if (r.payload.size() < 4) {
    err = "missing admin challenge";
    return false;
  }
  uint32_t challenge = parseAdminChallenge(r.payload);

  ParsedFrame r2;
  if (!send(Cmd::CHECK_RANDOM, buildCheckRandom(challenge, creds_.unlockKey), r2)) {
    err = "CHECK_RANDOM timed out";
    return false;
  }
  if (r2.hasResponseCode && r2.responseCode != Resp::SUCCESS) {
    err = "admin random check failed (status " + std::to_string(r2.responseCode) + ")";
    return false;
  }
  // The CHECK_RANDOM (0x30) response carries the battery level at payload[0]
  // (decrypted data[2]) — the same slot the SDK reads the "electric quantity"
  // from on any operation response. Capture it here so read_battery can report a
  // real value: the old IC-SEARCH probe read data[2] of an IC_MANAGE response,
  // which on a lock with no IC reader is a status byte (0x01 → the perpetual 1%).
  if (!r2.payload.empty() && r2.payload[0] <= 100) lastBattery_ = r2.payload[0];
  return true;
}

// Lock-side reason byte on a failed reply: decrypted [cmd][0x00][reason] — SDK
// entity/LockError.java. Without it every rejection reads as "status 0".
static const char* lockReason(int r) {
  switch (r) {
    case 1: return "CRC_CHECK_ERROR";
    case 2: return "NO_PERMISSION";
    case 3: return "ADMIN_CHECK_ERROR";
    case 5: return "IN_SETTING_MODE";
    case 6: return "NO_ADMIN";
    case 7: return "NOT_IN_SETTING_MODE";
    case 8: return "DYNAMIC_PWD_ERROR";
    case 10: return "NO_POWER";
    case 13: return "KEY_FLAG_INVALID";
    case 14: return "USER_TIME_EXPIRED";
    case 15: return "PASSWORD_LENGTH_INVALID";
    case 16: return "SUPER_PASSWORD_SAME_AS_DELETE_PASSWORD";
    case 17: return "USER_TIME_INEFFECTIVE";
    case 19: return "OPERATE_FAILED";
    case 20: return "PASSWORD_EXIST";
    case 21: return "PASSWORD_NOT_EXIST";
    case 22: return "NO_FREE_MEMORY";
    case 24: return "IC_CARD_NOT_EXIST";
    case 26: return "FINGERPRINT_NOT_EXIST";
    case 27: return "INVALID_COMMAND";
    case 28: return "LOCK_FROZEN";
    case 31: return "RECORD_NOT_EXIST";
    case 32: return "INVALID_PARAM";
    default: return "unknown";
  }
}

static OpResult resultFrom(const ParsedFrame& r) {
  if (!r.hasResponseCode) return {false, "missing lock status"};
  bool ok = r.responseCode == Resp::SUCCESS;
  if (ok) return {true, ""};
  std::string err = "lock returned status " + std::to_string(r.responseCode);
  if (!r.payload.empty()) {
    int reason = r.payload[0];
    err += " reason " + std::to_string(reason) + " (" + lockReason(reason) + ")";
  }
  return {false, err, r.responseCode};
}

bool TTLock::initLock(InitResult& out, std::string& err) {
  // Begin under the default key / default V3 version — the per-lock key doesn't
  // exist yet. The notify parser reads creds_.aesKey live, so swapping it mid-flow
  // (after GET_AES_KEY) makes every later frame decrypt with the new key.
  const auto pairingKey = defaultAesKey();
  if (pairingKey.size() != 16) {
    err = "Lock adoption requires a locally configured pairing key";
    return false;
  }
  setAesKey(pairingKey, LockVersion{});

  // 1) GET_AES_KEY ("SCIENER") under the default key; the response payload IS the
  //    new 16-byte per-lock key and its header carries the lock's real version.
  ParsedFrame r;
  if (!send(Cmd::GET_AES_KEY, buildGetAesKey(), r)) {
    err = "GET_AES_KEY timed out";
    return false;
  }
  if (r.responseCode != Resp::SUCCESS || r.payload.size() < 16) {
    err = "lock did not return a 16-byte AES key";
    return false;
  }
  setAesKey(Bytes(r.payload.begin(), r.payload.begin() + 16), r.version);

  // 2) ADD_ADMIN with a random adminPs + unlockKey, now under the per-lock key.
  uint32_t adminPs = randomU32();
  uint32_t unlockKey = randomU32();
  ParsedFrame r2;
  if (!send(Cmd::ADD_ADMIN, buildAddAdmin(adminPs, unlockKey), r2)) {
    err = "ADD_ADMIN timed out";
    return false;
  }
  if (r2.hasResponseCode && r2.responseCode != Resp::SUCCESS) {
    err = "ADD_ADMIN failed (status " + std::to_string(r2.responseCode) + ")";
    return false;
  }

  // 3) SEARCH_DEVICE_FEATURE — read the feature bitmask (best-effort, non-fatal).
  ParsedFrame r3;
  std::string features;
  if (send(Cmd::SEARCH_DEVICE_FEATURE, buildSearchFeature(), r3)) features = toHex(r3.payload);

  // 4) OPERATE_FINISHED — COMMIT the init transaction. Without it the lock rolls
  //    the just-added admin back on disconnect ("Bluetooth Administrator Deleted").
  ParsedFrame r4;
  if (!send(Cmd::OPERATE_FINISHED, buildOperateFinished(), r4) ||
      r4.responseCode != Resp::SUCCESS) {
    err = "OPERATE_FINISHED not confirmed";
    return false;
  }

  out.aesKeyHex = toHex(creds_.aesKey);
  out.adminPs = adminPs;
  out.unlockKey = unlockKey;
  out.version = creds_.version;
  out.features = features;
  return true;
}

OpResult TTLock::unlock(uint32_t unixSec, const LockDateTime& now) {
  // Unlock is the CONTROL path, NOT the admin handshake: CHECK_USER_TIME → UNLOCK,
  // with nothing in between. CHECK_USER_TIME returns a 4-byte per-session challenge
  // (psFromLock); the UNLOCK payload authorises with (psFromLock + unlockKey). An
  // admin-held lock carries no eKey window, so we pass a wide validity range.
  const LockDateTime kWideStart = {0, 1, 1, 0, 0, 0};       // 2000-01-01
  const LockDateTime kWideEnd = {99, 12, 31, 23, 59, 59};   // 2099-12-31
  ParsedFrame r;
  if (!send(Cmd::CHECK_USER_TIME, buildCheckUserTime(kWideStart, kWideEnd), r))
    return {false, "CHECK_USER_TIME timed out"};
  if (r.hasResponseCode && r.responseCode != Resp::SUCCESS)
    return {false, "user-time check failed (status " + std::to_string(r.responseCode) + ")",
            r.responseCode};
  // psFromLock is the first 4 bytes of the payload (same layout as the admin challenge).
  if (r.payload.size() < 4) return {false, "missing user-time challenge"};
  uint32_t psFromLock = parseAdminChallenge(r.payload);

  ParsedFrame r2;
  if (!send(Cmd::UNLOCK, buildUnlock(psFromLock, creds_.unlockKey, unixSec, now), r2))
    return {false, "unlock timed out"};
  return resultFrom(r2);
}

OpResult TTLock::readFeatures(std::string& features) {
  features.clear();
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::SEARCH_DEVICE_FEATURE, buildSearchFeature(), r))
    return {false, "capability read timed out"};
  OpResult res = resultFrom(r);
  if (!res.success) return res;
  // Battery byte followed by complete 32-bit feature words.
  if (r.payload.size() < 5 || (r.payload.size() - 1) % 4 != 0)
    return {false, "capability read: invalid feature bytes"};
  features = toHex(r.payload);
  return res;
}

OpResult TTLock::readBattery(int& pctOut) {
  // No dedicated battery command in V3 — the electric quantity sits at decrypted
  // offset 2 ([cmd][status][battery]…) of operation/list responses. A read-only
  // IC-card SEARCH lists cards (mutates nothing) and carries that byte, so use it
  // purely to sample the battery. Requires the admin handshake like any IC op.
  // The battery rides in the CHECK_RANDOM response, captured by beginAdmin into
  // lastBattery_ — no extra frame needed. The old IC-SEARCH probe read the wrong
  // byte on locks without an IC reader (a status byte, giving a constant 1%).
  lastBattery_ = -1;
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  if (lastBattery_ < 0)
    return {false, "battery read: no level in admin response"};  // retryable (no status 0)
  pctOut = lastBattery_;
  return {true, ""};
}

OpResult TTLock::ensureClockOnce(const LockDateTime& now) {
  if (clockCalibrated_) return {true, ""};
  // Calibrate inside the ADMIN session — NOT the adminless CHECK_USER_TIME path
  // the phone app (and ttlock-core) use. On a live V3 lock that path answers
  // TIME_CALIBRATE with LOCK_NO_PERMISSION (error 2, decoded from the frame trace),
  // so it never actually set the clock; a freshly-adopted lock then rejects every
  // PERIOD passcode (LOCK_CRC_CHECK_ERROR) because it can't place the window
  // against an unset clock. beginAdmin → TIME_CALIBRATE is what every other
  // management op here already does, and it authorises the calibrate.
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::TIME_CALIBRATE, buildTimeCalibrate(now), r))
    return {false, "time calibrate timed out"};
  OpResult res = resultFrom(r);
  if (res.success) clockCalibrated_ = true;
  return res;
}

OpResult TTLock::syncTime(const LockDateTime& now) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::TIME_CALIBRATE, buildTimeCalibrate(now), r))
    return {false, "time calibrate timed out"};
  return resultFrom(r);
}

OpResult TTLock::addPasscode(const std::string& code, PasscodeType type,
                             const LockDateTime& start, const LockDateTime& end) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::MANAGE_KEYBOARD_PASSWORD, buildAddPasscode(code, type, start, end), r))
    return {false, "add passcode timed out"};
  return resultFrom(r);
}

OpResult TTLock::addPermanentPasscode(const std::string& code) {
  // Provisioned as a PERIOD code ending 2099, NOT the protocol's true "permanent"
  // type (1): type-1 records never come back from PWD_LIST (observed on hardware —
  // the slot holding one answers status 0), which blinds both the audit list and
  // the remove-heal presence check. A period code ending 2099 behaves identically
  // at the keypad and is enumerable like every other code; the list parser maps
  // it back to "permanent" for reporting (see parsePasscodePage).
  return addPasscode(code, PasscodeType::Period, FAR_PAST, FAR_FUTURE);
}

OpResult TTLock::deletePasscode(const std::string& code, PasscodeType type) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::MANAGE_KEYBOARD_PASSWORD, buildDeletePasscode(code, type), r))
    return {false, "delete passcode timed out"};
  return resultFrom(r);
}

OpResult TTLock::clearPasscodes() {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::MANAGE_KEYBOARD_PASSWORD, buildClearPasscodes(), r))
    return {false, "clear passcodes timed out"};
  return resultFrom(r);
}

OpResult TTLock::listPasscodes(std::vector<PasscodeEntry>& out) {
  out.clear();
  std::string err;
  if (!beginAdmin(err)) {
    gw::Log.printf("[listpc] admin failed: %s\n", err.c_str());
    return {false, "admin handshake failed: " + err};
  }
  // The list is a slot-table walk: each page carries ONE entry plus a `next`
  // pointer that (observed on hardware) is just slot+1, and a FAILED status is
  // the lock saying "that slot is empty" — a hole left by a deleted code — NOT
  // end-of-list. Codes can live past a hole, so step over empties and only stop
  // after several consecutive ones (or an explicit 0xffff/repeat terminator).
  // The cap must clear the lock's ~200-code capacity plus hole probes.
  uint16_t seq = 0;
  int emptyRun = 0;
  for (int page = 0; page < 240; page++) {  // safety cap on pagination
    ParsedFrame r;
    // One in-session retry per page: re-requesting the same sequence is
    // idempotent, and a single dropped notification on a flaky link shouldn't
    // fail the whole read.
    if (!send(Cmd::PWD_LIST, buildGetPasscodes(seq), r) &&
        !send(Cmd::PWD_LIST, buildGetPasscodes(seq), r))
      return {false, "passcode list page " + std::to_string(page) + " timed out"};
    if (r.hasResponseCode && r.responseCode != Resp::SUCCESS) {
      if (++emptyRun >= 8) break;  // several empties in a row: end of the table
      gw::Log.printf("[listpc] seq %u empty (status %u) - probing next slot\n", seq,
                    r.responseCode);
      seq++;  // hole from a deleted code: step past it
      continue;
    }
    emptyRun = 0;
    PasscodePage pg = parsePasscodePage(r.data);
    for (auto& e : pg.codes) out.push_back(e);
    if (pg.codes.empty() || pg.nextSequence == 0 || pg.nextSequence == 0xffff ||
        pg.nextSequence == seq)
      break;
    seq = pg.nextSequence;
  }
  return {true, ""};
}

// ── Operation log ─────────────────────────────────────────────────────────────
OpResult TTLock::readOperateLog(std::vector<OperateRecord>& out, bool newOnly, bool* more) {
  out.clear();
  if (more) *more = false;
  std::string err;
  if (!beginAdmin(err)) {
    gw::Log.printf("[oplog] admin failed: %s\n", err.c_str());
    return {false, "admin handshake failed: " + err};
  }
  uint16_t seq = newOnly ? 0xffff : 0;
  // Page cap bounds one session's heap (the whole batch is JSON-serialised for
  // /jobs/report under a TLS handshake). Hitting it is NOT "done": `more` tells
  // the caller so the backend re-queues the pull and the walk continues.
  constexpr int MAX_PAGES = 64;
  for (int page = 0; page < MAX_PAGES; page++) {
    ParsedFrame r;
    // One in-session retry per page (same rationale as listPasscodes).
    if (!send(Cmd::GET_OPERATE_LOG, buildGetOperateLog(seq), r) &&
        !send(Cmd::GET_OPERATE_LOG, buildGetOperateLog(seq), r))
      return {false, "operate log page " + std::to_string(page) + " timed out"};
    OpResult st = resultFrom(r);
    // The lock answers status 0 once the cursor is past its last record (seen
    // after a full walk: seq 2,3,5,7,9 ok, then 0x0b -> 250001). That's "no more",
    // not a rejection — an admin failure would have surfaced in beginAdmin.
    if (!st.success) break;
    OperateLogPage pg = parseOperateLogPage(r.data);
    for (auto& e : pg.records) out.push_back(e);
    if (pg.records.empty() || pg.nextSequence == 0 || pg.nextSequence == 0xffff ||
        pg.nextSequence == seq)
      break;
    seq = pg.nextSequence;
    if (page == MAX_PAGES - 1 && more) *more = true;
  }
  gw::Log.printf("[oplog] %u record(s)%s\n", (unsigned)out.size(), (more && *more) ? ", more pending" : "");
  return {true, ""};
}

// ── IC cards ──────────────────────────────────────────────────────────────────
OpResult TTLock::addICCardBySwipe(std::string& cardNumberOut, uint32_t timeoutMs) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  bool ok = sendUntil(
      Cmd::IC_MANAGE, buildICEnterAddMode(),
      [](const ParsedFrame& f) { return parseICResponse(f.data).status == ICStatus::ADD_SUCCESS; },
      [](const ParsedFrame& f) {
        if (parseICResponse(f.data).status == ICStatus::ENTER_ADD_MODE)
          gw::Log.println("[addic] present the card to the lock now...");
      },
      r, timeoutMs);
  if (!ok) return {false, "card enrollment timed out"};
  cardNumberOut = parseICResponse(r.data).cardNumber;
  return {true, ""};
}

OpResult TTLock::addICCardByNumber(const std::string& card, const LockDateTime& start,
                                   const LockDateTime& end) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::IC_MANAGE, buildAddICByNumber(card, start, end), r))
    return {false, "add IC timed out"};
  return resultFrom(r);
}

OpResult TTLock::setICCardCycle(const std::string& card, const std::vector<CyclicEntry>& entries) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  // Clear-then-add, like the SDK: stale entries from an earlier revision of the
  // card must not survive. A clear on a card with no entries is a harmless no-op.
  if (!send(Cmd::CYCLIC, buildClearICCyclic(card), r)) return {false, "clear IC cycle timed out"};
  OpResult res = resultFrom(r);
  if (!res.success) return res;
  for (const auto& e : entries) {
    if (!send(Cmd::CYCLIC, buildAddICCyclic(card, e.weekDay, e.startMin, e.endMin), r))
      return {false, "add IC cycle timed out"};
    res = resultFrom(r);
    if (!res.success) return res;
  }
  return res;
}

OpResult TTLock::deleteICCard(const std::string& card) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::IC_MANAGE, buildDeleteIC(card), r)) return {false, "delete IC timed out"};
  return resultFrom(r);
}

OpResult TTLock::clearICCards() {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::IC_MANAGE, buildClearIC(), r)) return {false, "clear IC timed out"};
  return resultFrom(r);
}

OpResult TTLock::listICCards(std::vector<std::string>& out) {
  out.clear();
  std::string err;
  if (!beginAdmin(err)) {
    gw::Log.printf("[listic] admin failed: %s\n", err.c_str());
    return {false, "admin handshake failed: " + err};
  }
  uint16_t seq = 0;
  for (int page = 0; page < 16; page++) {  // safety cap on pagination
    ParsedFrame r;
    // One in-session retry per page (same rationale as listPasscodes).
    if (!send(Cmd::IC_MANAGE, buildSearchIC(seq), r) &&
        !send(Cmd::IC_MANAGE, buildSearchIC(seq), r))
      return {false, "card list page " + std::to_string(page) + " timed out"};
    OpResult st = resultFrom(r);
    if (!st.success) return st;
    ICListPage pg = parseICListPage(r.data);
    for (auto& c : pg.cards) out.push_back(c);
    if (pg.cards.empty() || pg.nextSequence == 0 || pg.nextSequence == 0xffff ||
        pg.nextSequence == seq)
      break;
    seq = pg.nextSequence;
  }
  return {true, ""};
}

// ── Settings ──────────────────────────────────────────────────────────────────
OpResult TTLock::setAutoLock(uint16_t seconds) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::AUTO_LOCK_MANAGE, buildSetAutoLock(seconds), r))
    return {false, "set auto-lock timed out"};
  return resultFrom(r);
}

// The lock holds a LIST of passage windows and the backend sends the COMPLETE set
// every time, so this is always clear-then-add — never a delta. An empty set is
// just the clear, i.e. passage mode off.
OpResult TTLock::setPassageMode(const std::string& spec) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::CONFIGURE_PASSAGE_MODE, buildClearPassageMode(), r))
    return {false, "clear passage mode timed out"};
  OpResult res = resultFrom(r);
  if (!res.success) return res;
  // One ADD per selected day — the lock's record holds a single weekday.
  for (const auto& w : parsePassageSpec(spec)) {
    for (uint8_t day : passageDays(w.weekdays)) {
      if (!send(Cmd::CONFIGURE_PASSAGE_MODE,
                buildAddPassageMode(day, w.startH, w.startM, w.endH, w.endM), r))
        return {false, "add passage window timed out"};
      res = resultFrom(r);
      if (!res.success) return res;
    }
  }
  return res;
}

OpResult TTLock::readPassageMode(std::vector<PassageEntry>& out, std::string& rawHex) {
  out.clear();
  rawHex.clear();
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  OpResult res;
  // Paged: data[PASSAGE_QUERY_NEXT] is the sequence for the next page, 0xff on the
  // last. A page past the end answers with a failure status, so a failed page
  // after the first just ends the walk with what we have.
  // ponytail: 32-page cap — no real lock holds that many windows.
  uint8_t seq = 0;
  for (int page = 0; page < 32; page++) {
    if (!send(Cmd::CONFIGURE_PASSAGE_MODE, buildQueryPassageMode(seq), r))
      return {false, "query passage mode timed out"};
    res = resultFrom(r);
    if (!res.success) {
      if (page == 0) return res;
      res.success = true;
      break;
    }
    if (!rawHex.empty()) rawHex += ' ';
    rawHex += toHex(r.data);
    for (const auto& e : parsePassageEntries(r.data, PASSAGE_QUERY_RECORDS)) out.push_back(e);
    if (r.data.size() <= PASSAGE_QUERY_NEXT || r.data[PASSAGE_QUERY_NEXT] == 0xff) break;
    seq = r.data[PASSAGE_QUERY_NEXT];
  }
  return res;
}

OpResult TTLock::setSound(uint8_t volume) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::AUDIO_MANAGE, buildSetSound(volume), r)) return {false, "set sound timed out"};
  return resultFrom(r);
}

OpResult TTLock::setSwitches(const std::string& spec) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::SWITCH, buildSetSwitch(spec), r))
    return {false, "set switches timed out"};
  return resultFrom(r);
}

OpResult TTLock::setLampTime(uint16_t seconds) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::LAMP, buildSetLampTime(seconds), r)) return {false, "set lamp time timed out"};
  return resultFrom(r);
}

OpResult TTLock::setSensitivity(uint8_t level) {
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::SENSITIVITY_MANAGE, buildSetSensitivity(level), r))
    return {false, "set sensitivity timed out"};
  return resultFrom(r);
}

OpResult TTLock::setParam(const std::string& spec) {
  uint16_t paramId = 0;
  Bytes value;
  // Validate before the admin handshake — a malformed spec is a backend bug, not
  // a lock problem, and shouldn't cost a BLE round trip to find out.
  if (!parseParamSpec(spec, paramId, value)) return {false, "bad param spec: " + spec};
  std::string err;
  if (!beginAdmin(err)) return {false, err};
  ParsedFrame r;
  if (!send(Cmd::PARAMETER_MANAGE, buildSetParam(paramId, value), r))
    return {false, "set param timed out"};
  return resultFrom(r);
}

}  // namespace ttlock
