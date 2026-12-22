#pragma once
// Keyper control-plane HTTP client — the gateway's link to the backend.
//   POST /jobs           heartbeat + sightings + claim   -> jobs to run
//   POST /jobs/report    report op results after a BLE session
//   POST /jobs/renew     extend the lease during a long session
//   GET  /wifi           networks the gateway may join
//   GET  /gateway-config poll + BLE-scan cadence (admin-editable)
// Auth on every call: `Authorization: Bearer <key>` + `X-Gateway-Id: <id>`.
#include <cstdint>
#include <string>
#include <vector>

#include "ble_scan.h"
#include "ttlock/commands.h"  // ttlock::PassageEntry (read_passage_mode report)

namespace gw {

// Consumes a rate-limited recovery request after sustained transport failures.
bool takeNetworkRecovery();
void discardApiConnection();

// The id this gateway presents as `X-Gateway-Id` on every API call. Resolved once
// at boot (see main.cpp): the WiFi MAC by default, or a config.h GATEWAY_ID
// override. Set it before the first request; until then the GATEWAY_ID macro is
// used as a fallback so a caller that forgets still authenticates.
void setGatewayId(const std::string& id);
const std::string& gatewayId();
// Bearer token for the active NVS server profile.
const std::string& apiKey();

// One materialised operation from a claimed job. `action` is the backend enum
// (ensure_passcode / remove_passcode / ensure_card / remove_card / ensure_fingerprint /
// remove_fingerprint). `value` is the passcode string or card-number string.
struct OpItem {
  std::string opId;
  std::string credId;
  std::string action;
  std::string value;        // payload.value — the code/card number (carried for BOTH
                            // ensure AND remove; TTLock deletes by value, not by id)
  long long validFrom = 0;  // epoch seconds, 0 = none
  long long validTo = 0;    // epoch seconds, 0 = none (=> permanent)
  int validFromOffsetMinutes = 0;
  int validToOffsetMinutes = 0;
  // payload.cycle — weekly windows for a cyclic ensure_card. Empty days = no cycle.
  std::vector<uint8_t> cycleDays;  // TTLock weekdays 1 (Mon) … 7 (Sun)
  uint16_t cycleStart = 0;         // minutes from midnight, lock-local
  uint16_t cycleEnd = 0;
};

// The lock's admin credentials, replayed by the backend on every job so the
// gateway can drive any adopted lock without baking secrets into firmware.
// `present` is false for an unadopted lock's adopt job (no creds yet).
struct JobCreds {
  bool present = false;
  std::string aesKeyHex;
  uint32_t adminPs = 0;
  uint32_t unlockKey = 0;
  uint8_t protocolType = 5;
  uint8_t subVersion = 3;
  uint8_t scene = 1;
  uint16_t groupId = 1;
  uint16_t orgId = 1;
};

struct Job {
  std::string lockId;
  std::string mac;  // canonical MAC the lock advertises — which device to open
  int attempt = 0;
  int utcOffsetMinutes = 0;  // site's current offset, refreshed on every claim
  JobCreds creds;   // admin credentials for this lock (absent for an adopt job)
  std::vector<OpItem> ops;
};

// One valid passcode read off a lock by a list_passcodes op.
struct PasscodeItem {
  std::string code;
  uint8_t type = 0;  // on-lock KeyboardPwdType: 1 permanent, 2 count, 3 period, 4 cyclic
};

// One access/operation record read off a lock by a read_access_logs op.
struct AccessRecord {
  long long at = 0;      // epoch seconds (UTC)
  int type = 0;          // TTLock LogOperate record type
  std::string who;       // passcode / card number / fingerprint id / app uid; empty = omit
  int battery = -1;
  uint32_t recordId = 0; // lock-side id on app records; 0 = omit
};

// Result of executing one op, sent back in POST /jobs/report.
struct OpReport {
  std::string opId;
  bool ok = false;
  std::string ttlockId;  // the lock's MAC, returned on ensure success; empty = omit
  std::string error;
  int code = -1;         // lock response status on failure (0 = definitive reject,
                         // backend parks the op instead of retrying); <0 = omit
  int battery = -1;      // battery % from a read_battery op; <0 = omit
  std::vector<std::string> cards;  // card numbers from a list_ic_cards op; empty = omit
  std::vector<PasscodeItem> passcodes;  // codes from a list_passcodes op; empty = omit
  // read_passage_mode: what the LOCK holds. `passageRaw` is the response body in
  // hex — always sent on success, since it's the ground truth if the decode is off.
  std::string passageRaw;
  std::vector<ttlock::PassageEntry> passage;
  bool hasPassage = false;              // read_passage_mode ran: emit even when empty
  std::vector<AccessRecord> records;    // from a read_access_logs op; sent as [] on success
  bool hasRecords = false;              // read_access_logs ran: emit `records` even when empty
  bool moreRecords = false;             // read_access_logs hit its page cap: backend should pull again
  // Adopt result: when set, the credential block is sent in `result` so the
  // backend can store the lock's freshly-minted admin credentials.
  bool hasCreds = false;
  std::string aesKeyHex;
  uint32_t adminPs = 0;
  uint32_t unlockKey = 0;
  uint8_t protocolType = 5;
  uint8_t subVersion = 3;
  uint8_t scene = 1;
  uint16_t groupId = 1;
  uint16_t orgId = 1;
  std::string features;
};

struct WifiNet {
  std::string ssid;
  std::string password;
  // BSSID filtering for this SSID (the backend's MAC inclusion/exclusion list):
  //   "all"   — join any AP advertising this SSID (bssids empty)
  //   "allow" — only join an AP whose BSSID is listed (whitelist)
  //   "block" — join any AP except those listed (blacklist)
  std::string mode = "all";
  std::vector<std::string> bssids;  // canonical hex-only uppercase MACs
};

// Loop-timing knobs from GET /gateway-config. Admin-editable in the portal
// (config/gateway); defaults to the config.h #defines until first fetched.
struct GatewayRuntimeConfig {
  std::string mqttEndpoint, mqttClientId, mqttPassword;
  uint16_t mqttPort = 443;
  uint32_t pollIntervalMs = 0;    // 0 = not yet fetched, caller should keep its default
  bool bleTxLog = false;  // per-frame [tx]/[rx] trace (see gw::bleTxLog)
  // Per-device network settings; absent in the response = keep the flashed default.
  bool hasStaticIp = false;
  std::string staticIp;
  bool hasStaticAfterFirstIp = false;
  bool staticAfterFirstIp = false;
  bool hasAntennaExternal = false;
  bool antennaExternal = false;
  std::string fwTarget;  // the version this gateway is pinned to ("" = unpinned)
};

// The static address the uplink is currently pinned to ("" = DHCP). Reported in
// telemetry so the portal shows what the device actually chose.
extern std::string staticIpActive;

// Result of GET /firmware — whether a newer OTA image is published for this build's
// board (FW_BOARD) and, if so, how to verify it. `update` is false when nothing is
// published or the published version already matches what this gateway runs.
struct FirmwareInfo {
  bool update = false;
  std::string version;  // the FW_VERSION the published image reports
  std::string md5;      // lowercase-hex MD5 of the .bin (Update verifies it)
  size_t size = 0;      // .bin byte length (Update.begin needs it)
};

class GatewayClient {
 public:
  // POST /jobs. Sends sightings + this gateway's own WiFi telemetry; fills jobsOut.
  // gatewayOpsOut: ops aimed at the GATEWAY itself ("reboot", "check_config"),
  // queued by an admin and cleared by the backend on delivery (at-most-once).
  bool pollJobs(const std::vector<Sighting>& sightings, std::vector<Job>& jobsOut,
                std::vector<std::string>& gatewayOpsOut, bool wake = false, bool mqttConnected = false);
  // POST /jobs/report for one lock. `unreachable` marks a TRANSPORT failure — the
  // BLE connect never landed, so no op was actually attempted; the backend records
  // the error and backs off without spending the ops' retry budget.
  // Returns true once the backend has consumed the report — a 200, or a 4xx it
  // will never accept (lock forgotten, lease gone); false (transport / 5xx) means
  // park it and retry.
  bool reportJob(const std::string& lockId, const std::vector<OpReport>& results,
                 bool unreachable = false);
  // POST /gateway-logs — ship buffered serial-log lines to the portal (shown under
  // the gateway's Logging section). Oldest line first.
  bool uploadLogs(const std::vector<std::string>& lines);
  // POST /jobs/renew — extend a lease. UNUSED since the backend sizes the lease
  // to the op count at claim time: calling this mid-BLE-session starves the lock
  // link on the C6's shared radio (coex holds BLE priority) and the lock drops us.
  bool renewLease(const std::string& lockId);
  // GET /wifi — networks the gateway may roam onto.
  bool fetchWifi(std::vector<WifiNet>& netsOut);
  // GET /gateway-config — poll + BLE-scan cadence.
  bool fetchGatewayConfig(GatewayRuntimeConfig& cfgOut);
  // GET /firmware — is a newer OTA image published for `board` than `currentVersion`?
  bool checkFirmware(const char* board, const char* currentVersion, FirmwareInfo& out);
  // GET /firmware/binary — download `board`'s published image and flash it into the
  // idle OTA slot, verifying `fw.md5`. Returns true once the image is written and
  // verified — the CALLER reboots (after flushing logs); false leaves the running
  // image untouched.
  bool downloadAndFlash(const char* board, const FirmwareInfo& fw);
};

}  // namespace gw
