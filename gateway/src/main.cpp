// Keyper access-control gateway — ESP32 (WROOM & C6) FLEET gateway for TTLock.
//
// Where the serial build (see git history) drove ONE known lock by hand over the
// console, this firmware is a stateless executor for the Keyper control plane:
//
//   1. BLE-scan for nearby TTLocks  ──────────────►  sightings (mac, rssi)
//   2. POST /jobs  (sightings + telemetry)  ───────►  claimed jobs (lockId, mac, ops)
//   3. for each job: open the lock over BLE, apply each op (add/remove passcode
//      or IC card), POST /jobs/report with the outcomes
//   4. periodically GET /wifi to learn extra uplinks
//
// The backend stores each lock's admin secrets and replays them on every job
// (`job.creds`), so the gateway can drive any adopted lock. An unadopted lock is
// adopted via an `adopt` op: the gateway runs the TTLock become-admin flow and
// reports the new credentials back. config.h LOCK_CREDS is now only an optional
// offline/bench fallback. The default API URL is in config.h. The second server
// profile, gateway keys and WiFi configuration are persisted in NVS.
#include <Arduino.h>
#include <ArduinoJson.h>
#include <NimBLEDevice.h>
#include <esp_sntp.h>
#include <Preferences.h>
#include <WiFi.h>
#include <esp_coexist.h>
#include <esp_mac.h>
#include <esp_system.h>
#include <esp_wifi.h>

#include <algorithm>
#include <cstring>
#include <vector>

#include "ble_scan.h"
#include "config.h"
#include "gateway_client.h"
#include "mqtt_wake.h"
#include "mesh.h"
#include "gwlog.h"
#include "ota_guard.h"
#include <esp_task_wdt.h>
#include "provision.h"
#include "server_profile.h"
#include <atomic>
#include "ttlock/ble_transport.h"
#include "ttlock/bytes.h"
#include "ttlock/datetime.h"
#include "ttlock/lock.h"

using namespace ttlock;

// The C6 shares a radio between WiFi and BLE. With WiFi always awake the
// initiator can miss several consecutive adverts even with BT preferred.
// Allow modem sleep only during the lock session, after claiming the job.
// Restore the station's previous mode before reporting or waiting for MQTT.
struct CoexBtScope {
  CoexBtScope() {
    esp_coex_preference_set(ESP_COEX_PREFER_BT);
#if CONFIG_IDF_TARGET_ESP32C6
    if (esp_wifi_get_ps(&previous) == ESP_OK && previous == WIFI_PS_NONE) {
      changed = esp_wifi_set_ps(WIFI_PS_MIN_MODEM) == ESP_OK;
      if (!changed) gw::Log.println("[wifi] failed to enable modem sleep for BLE");
    }
#endif
  }
  ~CoexBtScope() {
    esp_coex_preference_set(ESP_COEX_PREFER_BALANCE);
#if CONFIG_IDF_TARGET_ESP32C6
    if (changed && esp_wifi_set_ps(previous) != ESP_OK)
      gw::Log.println("[wifi] failed to restore power mode after BLE");
#endif
  }
#if CONFIG_IDF_TARGET_ESP32C6
 private:
  wifi_ps_type_t previous = WIFI_PS_NONE;
  bool changed = false;
#endif
};

static gw::GatewayClient g_api;
// Runtime list of joinable networks, persisted in NVS: seeded by the captive portal
// on first boot, then replaced by GET /wifi once the backend is reachable.
static std::vector<gw::WifiNet> g_networks;
static unsigned long g_lastWifiFetch = 0;
static Preferences g_prefs;

// ── helpers ──────────────────────────────────────────────────────────────────

// Canonicalise a MAC to hex-only uppercase for matching (drops case/separators).
static std::string normMac(const std::string& in) {
  std::string out;
  for (char c : in) {
    if (isxdigit((unsigned char)c)) out += (char)toupper((unsigned char)c);
  }
  return out;
}

// Resolve the id this gateway presents to the backend. Default: its WiFi-STA MAC
// (`gw-aabbccddeeff`) — a unique, eFuse-burned handle that's stable across reboots
// AND OTA, so one firmware image can serve a whole fleet without baking a per-device
// id in. A non-empty config.h GATEWAY_ID overrides it (bench/one-off devices). Read
// from eFuse directly so it works before the WiFi driver is even up.
static std::string resolveGatewayId() {
  if (GATEWAY_ID[0] != '\0') return GATEWAY_ID;  // explicit override wins
  uint8_t mac[6] = {0};
  esp_read_mac(mac, ESP_MAC_WIFI_STA);
  char buf[16];
  snprintf(buf, sizeof(buf), "gw-%02x%02x%02x%02x%02x%02x", mac[0], mac[1], mac[2], mac[3], mac[4],
           mac[5]);
  return buf;
}

// Find this gateway's local admin secrets for a lock MAC (null if we don't hold them).
static const LockCred* findCreds(const std::string& mac) {
  std::string want = normMac(mac);
  for (const auto& c : LOCK_CREDS) {
    if (normMac(c.mac) == want) return &c;
  }
  return nullptr;
}

static Credentials makeCreds(const LockCred& c) {
  Credentials out;
  out.aesKey = fromHex(c.aesKeyHex);
  out.adminPs = c.adminPs;
  out.unlockKey = c.unlockKey;
  out.version = {c.protocolType, c.subVersion, c.scene, c.groupId, c.orgId};
  return out;
}

// Build session credentials from the per-job `creds` the backend sends (the lock's
// admin secrets now live server-side, not in config.h).
static Credentials makeCredsFromJob(const gw::JobCreds& c) {
  Credentials out;
  out.aesKey = fromHex(c.aesKeyHex);
  out.adminPs = c.adminPs;
  out.unlockKey = c.unlockKey;
  out.version = {c.protocolType, c.subVersion, c.scene, c.groupId, c.orgId};
  return out;
}

// ── Time sync (NTP) ───────────────────────────────────────────────────────────
// The lock embeds the current time in unlock ops, and the passcode validity math
// in epochToLDT() assumes the system clock is real UTC. The ESP32 has no
// battery-backed RTC, so it boots at epoch 0 — we sync from NTP once WiFi is up,
// then re-sync once a day to correct the oscillator's drift. System time is kept
// in UTC (zero offsets here); the lock's local-time shift is applied per-use by
// epochToLDT (the site offset supplied with each job). Servers/interval are overridable in config.h.
#ifndef NTP_SERVER_1
#define NTP_SERVER_1 "pool.ntp.org"
#endif
#ifndef NTP_SERVER_2
#define NTP_SERVER_2 "time.google.com"
#endif
#ifndef TIME_SYNC_INTERVAL_MS
#define TIME_SYNC_INTERVAL_MS 86400000UL  // re-sync once a day
#endif

// Base cadence of loop() itself. The scan+poll cycle is gated by its own
// millis()-since-last check below, so this just needs to be short enough that
// it fires close to on-time (a few hundred ms of slop is fine).
#ifndef LOOP_TICK_MS
#define LOOP_TICK_MS 1000
#endif

// OTA — how often to ask the backend whether a newer firmware image is published
// for this board (GET /firmware). Cheap (one HTTP call), so a few hours is plenty;
// override in config.h. FW_BOARD is normally injected by platformio build_flags
// (see platformio.ini); the fallback keeps a hand-built firmware compiling.
#ifndef OTA_CHECK_MS
#define OTA_CHECK_MS 21600000UL  // ~6 h
#endif
#ifndef FW_BOARD
#define FW_BOARD "esp32-wroom"
#endif
#ifndef TASK_WDT_S
#define TASK_WDT_S 300  // loop task must yield at least this often (see setup)
#endif

// Fallback if an older config.h predates this knob (see config.example.h).
#ifndef GATEWAY_CONFIG_REFRESH_MS
#define GATEWAY_CONFIG_REFRESH_MS 300000  // re-fetch GET /gateway-config every 5 min
#endif

// Runtime loop-timing knobs, editable from the admin UI (portal → Gateway config).
// Seeded from the config.h #defines above; once GET /gateway-config is reachable
// its values take over and are persisted to NVS (see maybeRefreshGatewayConfig),
// so a portal-side change reaches this gateway on its next refresh, no re-flash.
static uint32_t g_pollIntervalMs = POLL_INTERVAL_MS;
static unsigned long g_lastConfigFetch = 0;
static unsigned long g_lastOtaCheck = 0;
static bool g_otaCheckDue = false;  // /gateway-config saw a pin ≠ FW_VERSION

static unsigned long g_lastTimeSync = 0;
static bool g_timeSynced = false;

// Kick off an SNTP sync and block briefly until the clock is set. Returns true
// once the clock reads past a sanity epoch (2021-01-01); the lock only needs the
// time to be roughly right, so we don't stall the loop more than ~5s waiting.
static bool syncTime() {
  configTime(0, 0, NTP_SERVER_1, NTP_SERVER_2);  // UTC — no TZ/DST offset here
  const time_t kSane = 1609459200;               // 2021-01-01; anything earlier = unsynced
  for (int i = 0; i < 50; i++) {
    time_t now = time(nullptr);
    if (now > kSane) {
      struct tm tmv;
      gmtime_r(&now, &tmv);
      gw::Log.printf("[time] synced %04d-%02d-%02d %02d:%02d:%02d UTC\n", tmv.tm_year + 1900,
                    tmv.tm_mon + 1, tmv.tm_mday, tmv.tm_hour, tmv.tm_min, tmv.tm_sec);
      return true;
    }
    delay(100);
  }
  // Leave no DNS lookup pending: arduino-esp32 3.x's hostByName() may call
  // dns_clear_cache() from this task, which fires SNTP's DNS callback without the
  // TCPIP core lock and asserts in udp_new (crash seen right after this timeout).
  esp_sntp_stop();
  gw::Log.println("[time] NTP sync timed out — will retry next loop");
  return false;
}

// Sync on first boot (and keep retrying until it lands), then once per
// TIME_SYNC_INTERVAL_MS. Best-effort: a failed re-sync leaves the timestamp stale
// so the next loop retries immediately. Requires WiFi to be connected.
static void maybeSyncTime() {
  if (g_timeSynced && millis() - g_lastTimeSync < TIME_SYNC_INTERVAL_MS) return;
  if (syncTime()) {
    g_timeSynced = true;
    g_lastTimeSync = millis();
  }
}

#ifndef WIFI_ENABLE_11AX
#define WIFI_ENABLE_11AX false
#endif

// ── WiFi ─────────────────────────────────────────────────────────────────────

// Set by the disconnect event, cleared by a successful join. The event is
// authoritative in a way WiFi.status() isn't (see wifiUp).
static volatile bool g_wifiDropped = false;

// Why the station dropped. The Arduino HAL prints these ("Reason: 200 -
// BEACON_TIMEOUT", "201 - NO_AP_FOUND") straight to printf, which the log tee can't
// see, so restate them through gw::Log — a gateway that keeps losing its uplink is
// exactly the case you need to diagnose from the portal rather than a serial cable.
static void onWifiDisconnected(arduino_event_id_t, arduino_event_info_t info) {
  g_wifiDropped = true;  // see wifiUp() — status alone lies after a re-association
  gw::Log.printf("[wifi] disconnected (reason %u)\n",
                 (unsigned)info.wifi_sta_disconnected.reason);
}

static void onWifiLostIp(arduino_event_id_t, arduino_event_info_t) {
  g_wifiDropped = true;
  gw::Log.println("[wifi] lost IP — rejoining to restore addressing");
}

static bool wifiKnows(const std::string& ssid) {
  for (const auto& n : g_networks)
    if (n.ssid == ssid) return true;
  return false;
}

// Persist the runtime network list to NVS so the next boot loads the backend's list
// directly instead of waiting to re-fetch it (and works even if /wifi is unreachable).
static void saveNetworksToNvs() {
  JsonDocument doc;
  JsonArray arr = doc["networks"].to<JsonArray>();
  for (const auto& n : g_networks) {
    JsonObject o = arr.add<JsonObject>();
    o["ssid"] = n.ssid;
    o["password"] = n.password;
    o["mode"] = n.mode;
    JsonArray b = o["bssids"].to<JsonArray>();
    for (const auto& m : n.bssids) b.add(m);
  }
  std::string out;
  serializeJson(doc, out);
  g_prefs.begin("keyper", false);
  g_prefs.putString("wifi", out.c_str());
  g_prefs.end();
}

// Load a previously-persisted network list from NVS into g_networks. Returns the
// number of entries loaded (0 if none stored yet / parse failure).
static size_t loadNetworksFromNvs() {
  g_prefs.begin("keyper", true);
  String s = g_prefs.getString("wifi", "");
  g_prefs.end();
  if (s.isEmpty()) return 0;
  JsonDocument doc;
  if (deserializeJson(doc, s.c_str())) return 0;
  for (JsonObjectConst n : doc["networks"].as<JsonArrayConst>()) {
    gw::WifiNet w;
    w.ssid = n["ssid"] | "";
    w.password = n["password"] | "";
    w.mode = n["mode"] | "all";
    for (JsonVariantConst b : n["bssids"].as<JsonArrayConst>()) {
      const char* m = b.as<const char*>();
      if (m && *m) w.bssids.push_back(m);
    }
    if (!w.ssid.empty()) g_networks.push_back(w);
  }
  return g_networks.size();
}

// Is a scanned AP (its BSSID already normalised) joinable under this network's
// MAC inclusion/exclusion list?
static bool bssidAllowed(const gw::WifiNet& net, const std::string& bssid) {
  const bool listed = std::any_of(net.bssids.begin(), net.bssids.end(),
                                  [&](const std::string& b) { return normMac(b) == bssid; });
  if (net.mode == "allow") return listed;   // whitelist
  if (net.mode == "block") return !listed;  // blacklist
  return true;                              // "all"
}

// The AP we last associated with successfully, so a reconnect can re-join it
// DIRECTLY instead of scanning first. This matters more than it looks: with the
// BLE controller active, WiFi.scanNetworks() frequently comes back with zero APs
// (both live on one 2.4GHz radio) — and loop() then re-scans every tick, so a
// single dropped beacon turned into minutes of "scan found no APs in range" while
// the AP was sitting there at −50 dBm the whole time.
static bool g_haveLastAp = false;
static std::string g_lastApSsid;
static std::string g_lastApPassword;
static int32_t g_lastApChannel = 0;
static uint8_t g_lastApBssid[6] = {0};

// Consecutive failed wifiConnect() attempts, for the escalating recovery below.
static int g_wifiFailures = 0;

// Associated AND addressed. "Associated" alone is not enough: the DHCP lease lands a
// moment after the association, and after the AP ages us out (reason 2, AUTH_EXPIRE)
// the driver re-associates on its own and WiFi.status() returns to WL_CONNECTED with
// no address or route — every HTTPS call then fails with EHOSTUNREACH ("Host is
// unreachable") while the loop cheerfully keeps polling into the void.
static bool linkReady() {
  return WiFi.status() == WL_CONNECTED && WiFi.localIP() != IPAddress((uint32_t)0);
}

// Is the uplink usable AND trusted? A disconnect event since the last successful
// join means we don't trust the link even if the driver has quietly re-associated —
// we re-join deliberately instead, which is what actually restores the route.
static bool wifiUp() { return !g_wifiDropped && linkReady(); }

// ── Static IP ────────────────────────────────────────────────────────────────
// Per-device settings: flashed defaults (config.h), overridden by the portal via
// /gateway-config and persisted to NVS. The gateway/mask/DNS for a static address
// always come from the last DHCP lease on that SSID ("lease" in NVS) — so a static
// IP on a never-joined network costs one DHCP join first, which is also exactly
// what STATIC_AFTER_FIRST_IP means.
static std::string g_staticIp = STATIC_IP;
static bool g_staticAfterFirstIp = STATIC_AFTER_FIRST_IP;

// ── Antenna ──────────────────────────────────────────────────────────────────
// Drives the board's RF switch (config.h ANTENNA_*_PIN). No-op on boards without
// one. Plain GPIO, so it can be flipped at runtime; callers re-join WiFi after.
static bool g_antennaExternal = ANTENNA_EXTERNAL;
static void applyAntenna() {
  if (ANTENNA_SEL_PIN < 0) return;
  if (ANTENNA_EN_PIN >= 0) {
    pinMode(ANTENNA_EN_PIN, OUTPUT);
    digitalWrite(ANTENNA_EN_PIN, LOW);  // LOW = switch enabled (XIAO C6)
  }
  pinMode(ANTENNA_SEL_PIN, OUTPUT);
  digitalWrite(ANTENNA_SEL_PIN, g_antennaExternal ? HIGH : LOW);
  gw::Log.printf("[rf] antenna: %s\n", g_antennaExternal ? "external" : "internal");
}

// Every LED we can reach from software, on or off. Held dark normally (power
// saving); only the factory-reset hold lights them. Power LEDs are hardwired.
static void statusLed(bool on) {
  if (STATUS_RGB_PIN >= 0) neopixelWrite(STATUS_RGB_PIN, on ? 32 : 0, 0, 0);  // WS2812: dim red / idle
  for (int pin : (int[])STATUS_LED_PINS) {
    if (pin < 0) continue;
    pinMode(pin, OUTPUT);
    digitalWrite(pin, on ? !STATUS_LED_OFF_LEVEL : STATUS_LED_OFF_LEVEL);
  }
}
static void ledsOff() { statusLed(false); }

// ── factory reset ────────────────────────────────────────────────────────────
// Wipe everything provisioned into NVS — WiFi list, name, API key, lease, static
// IP, poll config (and ota_guard's rollback bookkeeping, same namespace) — and
// reboot into the setup portal. The flashed image stays; it's a config reset.
static void factoryReset(const char* why) {
  gw::Log.printf("[reset] factory reset (%s) — wiping NVS, rebooting into the setup portal\n", why);
  Preferences p;
  p.begin("keyper", false);
  p.clear();
  p.end();
  delay(200);
  ESP.restart();
}

#ifndef RESET_BUTTON_PIN
#define RESET_BUTTON_PIN -1  // platformio.ini sets the board's BOOT pin per env
#endif
#ifndef RESET_HOLD_MS
#define RESET_HOLD_MS 5000
#endif

// Physical escape hatch for a gateway the portal can't reach (moved to a new
// site, wrong API key): hold BOOT for RESET_HOLD_MS while the firmware runs,
// then release. The wipe waits for the RELEASE because BOOT is a strapping pin —
// restarting with it held drops the chip into ROM download mode, not our image.
// Its own task: loop() blocks for whole BLE sessions and the portal never
// returns, so polling from either could miss the hold entirely.
static std::atomic<bool> returnToFirebase{false};
static void resetButtonTask(void*) {
  pinMode(RESET_BUTTON_PIN, INPUT_PULLUP);
  uint32_t held = 0;
  for (;;) {
    delay(50);
    if (digitalRead(RESET_BUTTON_PIN) == LOW) {
      held += 50;
      // Blink (2 Hz) while counting; solid once the hold is long enough = "release now".
      // Stays solid through the wipe; the reboot's ledsOff() clears it.
      statusLed(held >= RESET_HOLD_MS || (held / 250) % 2 == 0);
      if (held == RESET_HOLD_MS) gw::Log.println("[reset] BOOT held — release to factory reset");
      continue;
    }
    if (held >= RESET_HOLD_MS) factoryReset("button");
    // A shorter hold exits a mesh leaf or requests a return from standalone.
    else if (held >= 2000) {
      gw::mesh::leave();  // reboots a leaf, no-op on direct WiFi
      if (gw::standalone()) returnToFirebase = true;
    }
    if (held) statusLed(false);  // released early: no reset, lights back off
    held = 0;
  }
}

struct Lease {
  std::string ssid, ip, gw, mask, dns;
};
static Lease loadLease() {
  g_prefs.begin("keyper", true);
  String s = g_prefs.getString("lease", "");
  g_prefs.end();
  Lease l;
  JsonDocument d;
  if (s.isEmpty() || deserializeJson(d, s)) return l;
  l.ssid = d["ssid"] | "";
  l.ip = d["ip"] | "";
  l.gw = d["gw"] | "";
  l.mask = d["mask"] | "";
  l.dns = d["dns"] | "";
  return l;
}
static void saveLease(const std::string& ssid) {
  JsonDocument d;
  d["ssid"] = ssid;
  d["ip"] = WiFi.localIP().toString().c_str();
  d["gw"] = WiFi.gatewayIP().toString().c_str();
  d["mask"] = WiFi.subnetMask().toString().c_str();
  d["dns"] = WiFi.dnsIP().toString().c_str();
  std::string out;
  serializeJson(d, out);
  g_prefs.begin("keyper", false);
  g_prefs.putString("lease", out.c_str());
  g_prefs.end();
}

// Pick DHCP or static for this SSID and program the driver accordingly. Returns
// the static address chosen ("" = DHCP).
static std::string applyIpConfig(const std::string& ssid) {
  Lease l = loadLease();
  const bool haveLease = !l.ssid.empty() && l.ssid == ssid;
  std::string want = g_staticIp;
  if (want.empty() && g_staticAfterFirstIp && haveLease) want = l.ip;
  IPAddress ip, gw, mask, dns;
  if (want.empty() || !haveLease || !ip.fromString(want.c_str()) || !gw.fromString(l.gw.c_str()) ||
      !mask.fromString(l.mask.c_str())) {
    if (!want.empty()) gw::Log.printf("[wifi] static %s wanted but no lease for \"%s\" yet — DHCP first\n", want.c_str(), ssid.c_str());
    WiFi.config(INADDR_NONE, INADDR_NONE, INADDR_NONE);  // back to DHCP
    return "";
  }
  dns.fromString(l.dns.c_str());
  WiFi.config(ip, gw, mask, dns);
  return want;
}

// Associate with one AP, blocking up to 8s. Fills the last-good cache on success.
static bool wifiJoin(const std::string& ssid, const std::string& password, int32_t channel,
                     const uint8_t* bssid) {
  std::string staticIp = applyIpConfig(ssid);
  WiFi.begin(ssid.c_str(), password.c_str(), channel, bssid);
  // Wait on linkReady(), NOT wifiUp(): WiFi.begin tears down the current
  // association, so the disconnect event fires mid-wait and would keep wifiUp()
  // false for the whole window. Getting an address is the ground truth here.
  unsigned long start = millis();
  while (!linkReady() && millis() - start < 8000) delay(200);
  if (!linkReady()) {
    WiFi.disconnect();
    return false;
  }
  g_wifiDropped = false;  // deliberate join succeeded — the link is trusted again
  gw::Log.printf("[wifi] connected to \"%s\" (%s%s, %d dBm)\n", ssid.c_str(),
                 WiFi.localIP().toString().c_str(), staticIp.empty() ? " dhcp" : " static", WiFi.RSSI());
  gw::staticIpActive = staticIp;
  if (staticIp.empty()) {
    saveLease(ssid);  // remembers gw/mask/dns (and the IP, for STATIC_AFTER_FIRST_IP)
    // A static address is wanted and we now hold the lease that makes it possible:
    // drop the link so the next wifiConnect() re-joins pinned. Telemetry reports the
    // outcome (gateway.staticIp) on the next poll.
    if (!g_staticIp.empty() || g_staticAfterFirstIp) {
      gw::Log.println("[wifi] lease captured — re-joining with static IP");
      WiFi.disconnect();
      delay(200);
      return false;
    }
  }
  g_lastApSsid = ssid;
  g_lastApPassword = password;
  g_lastApChannel = channel;
  memcpy(g_lastApBssid, bssid, 6);
  g_haveLastAp = true;
  g_wifiFailures = 0;
  return true;
}

// Scan every AP in range and join the CLOSEST (strongest RSSI) one that matches a
// known network and passes its BSSID filter. Blocks up to ~8s per candidate.
static bool wifiConnect() {
  if (wifiUp()) return true;
  g_wifiFailures++;

  // Escalating recovery for a wedged radio. Re-issuing WiFi.begin on top of a
  // half-dead association usually just re-lands in it, and a driver that has stopped
  // seeing ANY AP (the "scan found no APs in range" loop, with the AP sitting at
  // −50 dBm) only comes back after the interface is cycled. Thresholds are a
  // calibration knob: ~5 attempts ≈ 30s, ~40 ≈ several minutes.
  if (g_wifiFailures > 40) {
    gw::Log.println("[wifi] uplink dead after 40 attempts — rebooting");
    delay(200);
    ESP.restart();
  }
  if (g_wifiFailures % 5 == 0) {
    gw::Log.printf("[wifi] %d failed attempts — cycling the radio\n", g_wifiFailures);
    gw::mesh::stopRadio();
    WiFi.disconnect(true, true);
    WiFi.mode(WIFI_OFF);
    delay(300);
  }
  WiFi.mode(WIFI_STA);
  // Mains-powered gateways favour availability over modem power savings.
  // Reapply after radio resets; BLE coexistence still shares radio time.
  WiFi.setAutoReconnect(false);  // the loop owns recovery and IP validation
  if (!WiFi.setSleep(false)) gw::Log.println("[wifi] failed to disable modem sleep");
#if CONFIG_IDF_TARGET_ESP32C6
  if (!WIFI_ENABLE_11AX) {
    esp_err_t err = esp_wifi_set_protocol(WIFI_IF_STA,
        WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N);
    if (err != ESP_OK) gw::Log.printf("[wifi] b/g/n compatibility failed: %s\n", esp_err_to_name(err));
  }
#endif

  // Fast path: re-join the AP that worked last time, no scan. It's still the right
  // AP in the overwhelmingly common case (a brief beacon loss, not a real move),
  // and skipping the scan is what keeps a reconnect from fighting BLE for the radio.
  // Only for the first few attempts — past that the AP is probably genuinely gone
  // and it's the scan that will find us a new one. The cache is KEPT either way
  // (a successful join anywhere overwrites it): dropping it after one failed rejoin
  // would surrender the fast path for good over a single transient wedge.
  if (g_haveLastAp && g_wifiFailures <= 3) {
    gw::Log.printf("[wifi] rejoining \"%s\" (last known AP)...\n", g_lastApSsid.c_str());
    if (wifiJoin(g_lastApSsid, g_lastApPassword, g_lastApChannel, g_lastApBssid)) return true;
  }

  int found = WiFi.scanNetworks();
  if (found <= 0) {
    gw::Log.println("[wifi] scan found no APs in range");
    WiFi.scanDelete();
    return false;
  }
  // Dump the first scan of each boot so a mis-listed BSSID can be diagnosed from
  // the portal's log (the tee ships these once the uplink comes up). Once per boot:
  // the log ring is 200 lines and a busy site scans 30+ APs.
  static bool s_scanLogged = false;
  if (!s_scanLogged) {
    s_scanLogged = true;
    gw::Log.printf("[wifi] scan: %d APs in range\n", found);
    for (int i = 0; i < found; i++) {
      gw::Log.printf("[wifi]   %s ch%d %d dBm \"%s\"%s\n", WiFi.BSSIDstr(i).c_str(), WiFi.channel(i),
                     WiFi.RSSI(i), WiFi.SSID(i).c_str(), wifiKnows(WiFi.SSID(i).c_str()) ? " *" : "");
    }
  }

  // One joinable AP: which known network it matched, plus the exact BSSID/channel so
  // WiFi.begin targets that specific AP rather than letting the driver re-pick.
  struct Candidate {
    int rssi;
    int32_t channel;
    uint8_t bssid[6];
    const gw::WifiNet* net;
  };
  std::vector<Candidate> cands;
  for (int i = 0; i < found; i++) {
    std::string ssid = WiFi.SSID(i).c_str();
    std::string bssid = normMac(WiFi.BSSIDstr(i).c_str());
    for (const auto& n : g_networks) {
      if (n.ssid != ssid || !bssidAllowed(n, bssid)) continue;
      Candidate c;
      c.rssi = WiFi.RSSI(i);
      c.channel = WiFi.channel(i);
      memcpy(c.bssid, WiFi.BSSID(i), 6);
      c.net = &n;
      cands.push_back(c);
      break;  // first known network matching this AP wins
    }
  }
  WiFi.scanDelete();

  if (cands.empty()) {
    gw::Log.println("[wifi] no known network in range");
    return false;
  }
  // Closest first.
  std::sort(cands.begin(), cands.end(), [](const Candidate& a, const Candidate& b) { return a.rssi > b.rssi; });

  for (const auto& c : cands) {
    gw::Log.printf("[wifi] joining \"%s\" %02X:%02X:%02X:%02X:%02X:%02X (%d dBm, %s list)...\n",
                   c.net->ssid.c_str(), c.bssid[0], c.bssid[1], c.bssid[2], c.bssid[3], c.bssid[4],
                   c.bssid[5], c.rssi, c.net->mode.c_str());
    if (wifiJoin(c.net->ssid, c.net->password, c.channel, c.bssid)) return true;
  }
  gw::Log.println("[wifi] candidate(s) in range but none associated");
  return false;
}

// Refresh the joinable-network list from the backend (best-effort). Once /wifi is
// reachable its list is authoritative: it replaces the runtime list (config kept as a
// fallback behind it) and is persisted so later boots use it directly.
static void maybeRefreshWifi() {
  if (gw::mesh::satellite()) return;
  if (millis() - g_lastWifiFetch < WIFI_REFRESH_MS && g_lastWifiFetch != 0) return;
  g_lastWifiFetch = millis();
  std::vector<gw::WifiNet> fetched;
  if (!g_api.fetchWifi(fetched)) return;
  // Backend list first, then keep anything we already knew (the portal-provisioned
  // network) as a fallback — an empty or wrong /wifi push must not strand us.
  for (const auto& n : g_networks) {
    if (std::none_of(fetched.begin(), fetched.end(), [&](const gw::WifiNet& f) { return f.ssid == n.ssid; }))
      fetched.push_back(n);
  }
  g_networks = fetched;
  saveNetworksToNvs();
  gw::Log.printf("[wifi] %u network(s) from /wifi (persisted to NVS)\n", (unsigned)fetched.size());
}

// ── Runtime loop-timing config ──────────────────────────────────────────────

// Persist the current poll cadence to NVS so a later boot uses the
// backend's values directly instead of the config.h defaults until the next fetch.
static void saveGatewayConfigToNvs() {
  g_prefs.begin("keyper", false);
  g_prefs.putUInt("pollMs", g_pollIntervalMs);
  g_prefs.putUChar("bleLog", gw::bleTxLog ? 1 : 0);
  g_prefs.putString("sip", g_staticIp.c_str());
  g_prefs.putUChar("safi", g_staticAfterFirstIp ? 1 : 0);
  g_prefs.putUChar("antx", g_antennaExternal ? 1 : 0);
  g_prefs.end();
}

// Load a previously-persisted cadence from NVS. Returns false (leaving the config.h
// defaults in place) if nothing has been stored yet.
static bool loadGatewayConfigFromNvs() {
  g_prefs.begin("keyper", true);
  uint32_t poll = g_prefs.getUInt("pollMs", 0);
  uint8_t bleLog = g_prefs.getUChar("bleLog", 0);
  if (g_prefs.isKey("sip")) g_staticIp = g_prefs.getString("sip").c_str();
  if (g_prefs.isKey("safi")) g_staticAfterFirstIp = g_prefs.getUChar("safi") != 0;
  if (g_prefs.isKey("antx")) g_antennaExternal = g_prefs.getUChar("antx") != 0;
  g_prefs.end();
  if (poll == 0) return false;
  g_pollIntervalMs = poll;
  gw::bleTxLog = bleLog != 0;
  return true;
}

// Refresh the poll cadence from the backend (best-effort), same cadence
// pattern as maybeRefreshWifi. Once /gateway-config is reachable its values are
// authoritative and persisted, so a later boot uses them directly even if the
// endpoint is briefly unreachable.
static void maybeRefreshGatewayConfig() {
  if (millis() - g_lastConfigFetch < GATEWAY_CONFIG_REFRESH_MS && g_lastConfigFetch != 0) return;
  g_lastConfigFetch = millis();
  gw::GatewayRuntimeConfig cfg;
  if (!g_api.fetchGatewayConfig(cfg)) return;
  gw::configureMqtt(cfg.mqttEndpoint, cfg.mqttClientId, cfg.mqttPort, cfg.mqttPassword);
  // Pinned to something else → check for the image now rather than in ~6 h.
  if (!cfg.fwTarget.empty() && cfg.fwTarget != FW_VERSION) g_otaCheckDue = true;
  const std::string staticIp = cfg.hasStaticIp ? cfg.staticIp : g_staticIp;
  const bool staticAfter = cfg.hasStaticAfterFirstIp ? cfg.staticAfterFirstIp : g_staticAfterFirstIp;
  const bool antennaExt = cfg.hasAntennaExternal ? cfg.antennaExternal : g_antennaExternal;
  const bool antennaChanged = antennaExt != g_antennaExternal;
  const bool netChanged = staticIp != g_staticIp || staticAfter != g_staticAfterFirstIp || antennaChanged;
  if (!netChanged && cfg.pollIntervalMs == g_pollIntervalMs && cfg.bleTxLog == gw::bleTxLog)
    return;
  g_staticIp = staticIp;
  g_staticAfterFirstIp = staticAfter;
  g_antennaExternal = antennaExt;
  if (antennaChanged) applyAntenna();
  g_pollIntervalMs = cfg.pollIntervalMs;
  gw::bleTxLog = cfg.bleTxLog;
  saveGatewayConfigToNvs();
  gw::Log.printf("[config] poll=%ums txlog=%u staticIp=\"%s\" staticAfterFirst=%u (from /gateway-config, persisted to NVS)\n",
                (unsigned)g_pollIntervalMs, gw::bleTxLog ? 1 : 0,
                g_staticIp.c_str(), g_staticAfterFirstIp ? 1 : 0);
  if (netChanged && !gw::mesh::satellite()) {
    // Re-join so the new address policy applies now, not on the next drop.
    gw::Log.println("[wifi] network settings changed — re-joining");
    gw::discardApiConnection();
    gw::serviceMqtt(false);
    WiFi.disconnect();
  }
}

// ── OTA firmware update ──────────────────────────────────────────────────────

// Ask the backend whether a newer image is published for THIS board (FW_BOARD),
// and if so download + flash it. Called from loop() at the top of a tick — i.e.
// between poll cycles, never mid-BLE-session — because a successful flash reboots
// and must not interrupt a job. Runs once at boot (g_lastOtaCheck == 0) then every
// OTA_CHECK_MS, or sooner when /gateway-config reports a pin that differs from us
// (g_otaCheckDue). A failed download just logs and retries next window; the running
// image is untouched until a full, MD5-verified image lands in the idle slot.
//
// Never while THIS image is still unconfirmed (ota_guard.h): prove we work before
// flashing anything else. And never while a rollback is still unreported: the
// backend would hand us the same broken version straight back.
static void maybeUploadLogs();
static void maybeCheckOta() {
  if (gw::mesh::satellite()) return;
  if (!g_otaCheckDue && g_lastOtaCheck != 0 && millis() - g_lastOtaCheck < OTA_CHECK_MS) return;
  if (gw::otaPending() || !gw::otaFailedVersion().empty()) return;
  g_otaCheckDue = false;
  g_lastOtaCheck = millis();
  gw::FirmwareInfo fw;
  if (!g_api.checkFirmware(FW_BOARD, FW_VERSION, fw) || !fw.update) return;
  if (gw::otaRefused(fw.version)) return;
  gw::Log.printf("[ota] update available for %s: %s -> %s\n", FW_BOARD, FW_VERSION, fw.version.c_str());
  gw::pauseMqtt();  // recover the TLS buffers for the OTA download
  if (!g_api.downloadAndFlash(FW_BOARD, fw)) return;
  maybeUploadLogs();  // best effort: let the portal show the flash before we go
  delay(200);
  ESP.restart();
}

// ── Log upload ───────────────────────────────────────────────────────────────

// Everything the firmware prints is tee'd into gw::Log's ring buffer (see gwlog.h).
// Ship it to the control plane on this cadence; the portal renders it under each
// gateway's Logging section. On failure the lines go back on the buffer so a flaky
// uplink delays the log rather than losing it.
#ifndef LOG_UPLOAD_MS
#define LOG_UPLOAD_MS 30000
#endif
// Max log lines serialized into one /gateway-logs POST. Bounds the transient heap
// used to build the body — the whole ring buffer at once was the OOM. A backlog
// beyond this drains over successive ticks (see maybeUploadLogs).
#ifndef LOG_UPLOAD_MAX
#define LOG_UPLOAD_MAX 20
#endif

// Largest free block mbedTLS needs to complete a handshake (16KB rx + 16KB tx
// buffers + cert chain parsing); below this the connect fails with
// "X509 - Allocation of memory failed". ponytail: eyeballed, tune if it recurs.
#ifndef TLS_MIN_ALLOC
#define TLS_MIN_ALLOC 48000
#endif

static unsigned long g_lastLogUpload = 0;

static void maybeUploadLogs() {
  if (millis() - g_lastLogUpload < LOG_UPLOAD_MS && g_lastLogUpload != 0) return;
  // Don't spend a TLS handshake on a link we already know is down — the /jobs poll
  // in the same tick may have just discovered that.
  if (!gw::mesh::satellite() && !wifiUp()) return;
  if (gw::Log.empty()) return;
  // Bound the batch. A long backlog (up to the ring buffer's cap, e.g. after a WiFi
  // outage) serialized in ONE POST is the heap spike that OOM-aborted the gateway;
  // take at most LOG_UPLOAD_MAX oldest lines and leave the rest for the next pass.
  std::vector<std::string> lines = gw::Log.take(LOG_UPLOAD_MAX);
  if (!g_api.uploadLogs(lines)) {
    // Re-queue the batch only while the heap can still afford the TLS handshake
    // that would ship it. Below that, the buffered log IS what's starving every
    // HTTPS call (report, poll, this) — drop the batch (serial already carried it)
    // rather than wedge the gateway behind its own diagnostics.
    if (ESP.getMaxAllocHeap() >= TLS_MIN_ALLOC) gw::Log.putBack(std::move(lines));
    else Serial.printf("[log] heap tight (max block %u) — dropped %u buffered line(s)\n",
                       (unsigned)ESP.getMaxAllocHeap(), (unsigned)lines.size());
    g_lastLogUpload = millis();  // failed — wait a full interval before retrying
    return;
  }
  // Drained a capped slice; if more is buffered, come back next tick instead of
  // waiting the full interval, so a backlog clears quickly without a big batch.
  g_lastLogUpload = gw::Log.empty() ? millis() : 0;
}

// ── gateway ops ──────────────────────────────────────────────────────────────

// Ops aimed at the GATEWAY itself (not a lock), delivered in the /jobs response
// (`gatewayOps`) and cleared by the backend on delivery — at-most-once, so an op
// lost to a crash is simply re-queued by the admin. Runs AFTER this poll's lock
// jobs, so a reboot never abandons a lease we just claimed.
static void handleGatewayOps(const std::vector<std::string>& ops, bool reportsClear) {
  for (const auto& op : ops) {
    if (op == "check_config") {
      // Re-fetch everything admin-editable NOW instead of on the periodic timers:
      // /gateway-config (poll cadence, static IP, antenna), /wifi (uplinks), and
      // the OTA firmware check (normally ~6 h apart).
      gw::Log.println("[op] check_config - refreshing config, wifi and firmware now");
      g_lastConfigFetch = 0;
      g_lastWifiFetch = 0;
      g_otaCheckDue = true;
      maybeRefreshGatewayConfig();
      if (!wifiUp()) continue;  // rejoin first, refresh timers are still due
      maybeRefreshWifi();
      maybeCheckOta();  // may flash + reboot if a newer image is pinned/published
    } else if (op == "server_profile" || op == "switch_firebase") {
      if (reportsClear) gw::processServerOp(op);
      else gw::Log.println("[server] switch blocked by unsent reports, retry when clear");
    } else if (op == "reboot") {
      gw::Log.println("[op] reboot - restarting now");
      g_lastLogUpload = 0;
      maybeUploadLogs();  // best effort: let the portal show why we went down
      delay(200);
      ESP.restart();
    } else if (op == "factory_reset") {
      gw::Log.println("[op] factory_reset - wiping provisioning, rebooting into the setup portal");
      g_lastLogUpload = 0;
      maybeUploadLogs();  // best effort: the portal keeps the last words
      factoryReset("portal op");
    } else {
      gw::Log.printf("[op] unknown gateway op \"%s\" - ignored\n", op.c_str());
    }
  }
}

// ── op execution ─────────────────────────────────────────────────────────────

// Whether the lock still holds `code` among its valid passcodes / `card` among
// its cards. Used on the remove-op failure path: a delete for a value the lock
// no longer holds (locks purge lapsed period passcodes themselves; codes can be
// cleared manually or by a factory reset) errors, but the op's goal — "value not
// on the lock" — already holds. Reporting that as a failure makes the backend
// retry the delete forever and wedges the lock's job queue behind it.
// A FAILED list read proves nothing, so both helpers assume the value is still
// present — the remove op keeps its failure and retries, rather than being
// marked done on no evidence.
static bool passcodePresent(TTLock& lock, const std::string& code) {
  std::vector<PasscodeEntry> codes;
  if (!lock.listPasscodes(codes).success) return true;
  for (const auto& e : codes)
    if (e.code == code) return true;
  return false;
}
static bool icCardPresent(TTLock& lock, const std::string& card) {
  std::vector<std::string> cards;
  if (!lock.listICCards(cards).success) return true;
  for (const auto& c : cards)
    if (c == card) return true;
  return false;
}

static gw::OpReport execOp(TTLock& lock, const gw::OpItem& op, const std::string& mac, int utcOffsetMinutes) {
  gw::OpReport r;
  r.opId = op.opId;

  if (op.action == "ensure_passcode") {
    // Windowed code: calibrate the lock's clock first, exactly as the phone app
    // does before every period add (ttlock-core addPasscode). A freshly-adopted
    // lock's clock is factory garbage and the lock validates/enforces the window
    // against it. Once per session; best-effort (the add is the verdict).
    if (op.validTo != 0 && g_timeSynced) {
      OpResult cal = lock.ensureClockOnce(epochToLDT((long long)time(nullptr), utcOffsetMinutes));
      if (!cal.success)
        gw::Log.printf("  [ensure_passcode] clock calibrate failed: %s\n", cal.error.c_str());
    }
    const LockDateTime start = op.validFrom ? epochToLDT(op.validFrom, op.validFromOffsetMinutes) : FAR_PAST;
    auto add = [&] {
      return op.validTo == 0
                 ? lock.addPermanentPasscode(op.value)
                 : lock.addPasscode(op.value, PasscodeType::Period, start, epochToLDT(op.validTo, op.validToOffsetMinutes));
    };
    OpResult res = add();
    if (!res.success && res.code == 0) {
      // The same duplicate trap ensure_card heals below. A rejection (status 0, NOT
      // a timeout/dead link) usually means the lock already holds this code —
      // including a record with a different/lapsed window, which the valid-only
      // PWD_LIST hides and which may no longer open the door. Ensure means "this
      // code works afterwards", so delete and re-add once. The delete frame carries
      // a TYPE byte the lock matches on, and a hidden record can be any of the four
      // (fleet evidence: a code rejected on one lock while listing clean, healed
      // only by a delete of a type we weren't trying) — so sweep them all;
      // deleting a type that holds no such record is a harmless status-0 no-op.
      gw::Log.printf("  [ensure_passcode] add rejected (%s) - deleting all types and retrying\n",
                     res.error.c_str());
      lock.deletePasscode(op.value, PasscodeType::Permanent);
      lock.deletePasscode(op.value, PasscodeType::Period);
      lock.deletePasscode(op.value, PasscodeType::Count);
      lock.deletePasscode(op.value, PasscodeType::Cyclic);  // best-effort; the re-add is the verdict
      res = add();
    }
    if (!res.success && res.code == 0 && op.validTo == 0) {
      // Permanent code still rejected after the heal. We normally encode
      // "permanent" as a period code ending 2099 so it enumerates in PWD_LIST
      // audits — but that encoding is OURS, not the SDK's, and some firmware
      // rejects it (observed per-lock in the fleet). The official SDK sends true
      // PERMANENT (type 1, start only; decompiled e.java + ttlock-core agree), so
      // fall back to that. Trade-off: the code then works at the keypad but is
      // invisible to PWD_LIST on that lock (type-1 records don't enumerate).
      gw::Log.println("  [ensure_passcode] period-2099 form rejected - retrying as true permanent (type 1)");
      res = lock.addPasscode(op.value, PasscodeType::Permanent, FAR_PAST, FAR_FUTURE);
    }
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;
    // ttlockId carries the lock's MAC (which lock confirmed it). Deletion later uses the
    // stored value (TTLock deletes by code), not this — so leading zeros are safe now.
    if (res.success) r.ttlockId = mac;

  } else if (op.action == "remove_passcode") {
    // The remove op carries the code in payload.value (the backend remembers it).
    // The backend doesn't know which TYPE the code was added as — windowed codes
    // are Period, the rest Permanent — and the delete frame carries a type byte
    // the lock matches on, so try both before calling it a failure.
    OpResult res = lock.deletePasscode(op.value, PasscodeType::Permanent);
    if (!res.success) res = lock.deletePasscode(op.value, PasscodeType::Period);
    if (!res.success && !passcodePresent(lock, op.value)) {
      gw::Log.println("  [remove_passcode] delete failed but code is not on the lock - done");
      res = {true, ""};
    }
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "ensure_card") {
    // Every card carries its validity bounds, so expiry works while offline.
    // Weekly schedules additionally install their cyclic entries.
    const bool cyclic = !op.cycleDays.empty();
    if ((cyclic || op.validFrom || op.validTo) && g_timeSynced) {
      OpResult cal = lock.ensureClockOnce(epochToLDT((long long)time(nullptr), utcOffsetMinutes));
      if (!cal.success)
        gw::Log.printf("  [ensure_card] clock calibrate failed: %s\n", cal.error.c_str());
    }
    auto add = [&] {
      OpResult a = lock.addICCardByNumber(op.value,
                                        op.validFrom ? epochToLDT(op.validFrom, op.validFromOffsetMinutes) : FAR_PAST,
                                        op.validTo ? epochToLDT(op.validTo, op.validToOffsetMinutes) : FAR_FUTURE);
      if (a.success && cyclic) {
        std::vector<CyclicEntry> entries;
        for (uint8_t d : op.cycleDays) entries.push_back({d, op.cycleStart, op.cycleEnd});
        a = lock.setICCardCycle(op.value, entries);
        if (!a.success)
          gw::Log.printf("  [ensure_card] weekly windows failed: %s\n", a.error.c_str());
      } else if (a.success) {
        // Cyclic entries key by card NUMBER and outlive delete/re-add, so a card
        // re-issued from a weekly schedule back to plain would stay restricted.
        // Best-effort clear (a no-op frame on cards that never had entries, a
        // harmless failure on firmware without 0x70) so "permanent" means it.
        lock.setICCardCycle(op.value, {});
      }
      return a;
    };
    OpResult res = add();
    if (!res.success && res.code == 0) {
      // A definitive rejection (status 0, NOT a timeout/dead link — retrying
      // those here just triples the traffic on a broken transport) means the
      // lock already holds this number — including one enrolled earlier with a
      // lapsed/invalid window, which the valid-only SEARCH list hides and which
      // won't open the door. Ensure semantics are "this number works
      // afterwards", so delete the number and re-add once. (A half-applied
      // cyclic add — card on, weekly windows rejected — heals the same way.)
      gw::Log.println("  [ensure_card] add rejected - deleting existing entry and retrying");
      lock.deleteICCard(op.value);  // best-effort; the retry is the verdict
      res = add();
    }
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;
    if (res.success) r.ttlockId = mac;

  } else if (op.action == "remove_card") {
    OpResult res = lock.deleteICCard(op.value);
    if (!res.success && !icCardPresent(lock, op.value)) {
      gw::Log.println("  [remove_card] delete failed but card is not on the lock - done");
      res = {true, ""};
    }
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "unlock") {
    // One-shot remote unlock (control path). Pass real UTC epoch seconds plus the
    // lock's local wall clock (epochToLDT applies the site offset) for the
    // embedded operation-log timestamp. NTP keeps the clock honest (see maybeSyncTime).
    long long epoch = (long long)time(nullptr);
    OpResult res = lock.unlock((uint32_t)epoch, epochToLDT(epoch, utcOffsetMinutes));
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "read_features") {
    OpResult res = lock.readFeatures(r.features);
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "read_battery") {
    // Sample the lock's battery level (read-only) and report the percentage back.
    int pct = -1;
    OpResult res = lock.readBattery(pct);
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;
    if (res.success && pct >= 0) r.battery = pct;

    // Piggyback a clock calibration on the battery sweep so the lock's wall clock
    // (used for unlock log timestamps and passcode validity) doesn't drift. The
    // ESP32 clock is NTP-synced (see maybeSyncTime); pass the lock's local time
    // (epochToLDT applies the site offset). Fail the op if calibration fails so
    // the daily sync retries instead of silently leaving the old DST time.
    if (g_timeSynced) {
      long long epoch = (long long)time(nullptr);
      OpResult cal = lock.syncTime(epochToLDT(epoch, utcOffsetMinutes));
      if (!cal.success) {
        r.ok = false;
        r.error = "clock sync failed: " + cal.error;
        r.code = -1; // A failed clock write is retryable, not a definitive credential rejection.
      }
    } else {
      r.ok = false;
      r.error = "clock sync deferred: gateway time is not NTP-synced";
    }

  } else if (op.action == "clear_credentials") {
    // One-shot wipe: every keyboard passcode + every IC card, in one op. The
    // backend empties actual.credentials on success and the post-report
    // reconcile re-provisions everything still desired, so a half-applied wipe
    // must NOT report ok — the second clear may have failed with credentials
    // still on the lock.
    OpResult res = lock.clearPasscodes();
    if (res.success) {
      res = lock.clearICCards();
      if (!res.success) res.error = "passcodes cleared but IC clear failed: " + res.error;
    } else {
      res.error = "passcode clear failed: " + res.error;
    }
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "read_passage_mode") {
    // One-shot diagnostic read: what passage windows does the LOCK actually hold?
    // Read-only. The raw response hex rides along on success so a wrong record
    // offset shows up as data rather than as a plausible-looking wrong decode.
    OpResult res = lock.readPassageMode(r.passage, r.passageRaw);
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;
    if (res.success) r.hasPassage = true;

  } else if (op.action == "list_ic_cards") {
    // One-shot IC-card list read: paginate every card number on the lock and
    // report them back. Read-only — mutates nothing on the lock. A failed read
    // reports failure (retried by the backend), never an empty "success".
    OpResult res = lock.listICCards(r.cards);
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "list_passcodes") {
    // One-shot passcode list read: paginate every valid pin code on the lock
    // and report code + type back. Read-only — mutates nothing on the lock.
    // Same failure semantics as list_ic_cards.
    std::vector<PasscodeEntry> codes;
    OpResult res = lock.listPasscodes(codes);
    for (const auto& e : codes) r.passcodes.push_back({e.code, e.type});
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "read_access_logs") {
    // One-shot access-log pull: only records the lock hasn't handed out yet (the
    // lock keeps that cursor), so each run is "everything since the last pull".
    // Read-only. Record times are the lock's wall clock — undo the tz shift that
    // epochToLDT applies when we set it, so the backend gets real UTC epochs.
    // shortcut: older records spanning DST use the current offset; add per-record timezone conversion for historical accuracy.
    std::vector<OperateRecord> recs;
    bool more = false;
    OpResult res = lock.readOperateLog(recs, true, &more);
    for (const auto& e : recs) {
      struct tm tmv = {};
      tmv.tm_year = 100 + e.at.yy;
      tmv.tm_mon = e.at.MM - 1;
      tmv.tm_mday = e.at.dd;
      tmv.tm_hour = e.at.HH;
      tmv.tm_min = e.at.mm;
      tmv.tm_sec = e.at.ss;
      gw::AccessRecord a;
      a.at = (long long)mktime(&tmv) - (long long)utcOffsetMinutes * 60;  // TZ is UTC on the gateway
      a.type = e.type;
      a.who = e.who;
      a.battery = e.battery;
      a.recordId = e.recordId;
      r.records.push_back(a);
    }
    r.hasRecords = res.success;
    r.moreRecords = more;
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "adopt") {
    // Become the lock's admin and report the freshly-minted credentials back so
    // the backend can store them. initLock drives the default-key handshake itself.
    InitResult ir;
    std::string err;
    if (lock.initLock(ir, err)) {
      r.ok = true;
      r.ttlockId = mac;
      r.hasCreds = true;
      r.aesKeyHex = ir.aesKeyHex;
      r.adminPs = ir.adminPs;
      r.unlockKey = ir.unlockKey;
      r.protocolType = ir.version.protocolType;
      r.subVersion = ir.version.subVersion;
      r.scene = ir.version.scene;
      r.groupId = ir.version.groupId;
      r.orgId = ir.version.orgId;
      r.features = ir.features;
    } else {
      r.ok = false;
      r.error = err;
    }

  } else if (op.action == "set_auto_lock") {
    // payload.value carries the auto-lock delay in seconds (decimal string); 0 disables.
    long secs = strtol(op.value.c_str(), nullptr, 10);
    if (secs < 0) secs = 0;
    if (secs > 0xffff) secs = 0xffff;
    OpResult res = lock.setAutoLock((uint16_t)secs);
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "set_passage_mode") {
    // payload.value is the lock's COMPLETE window set, ";"-separated
    // "mask:HHMM-HHMM" ("7f:0600-1100;7f:1300-2000"); "0" clears, "1" is the
    // legacy all-day payload.
    OpResult res = lock.setPassageMode(op.value);
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "set_sound") {
    // payload.value is the volume level "0".."5" (0 = mute).
    long vol = strtol(op.value.c_str(), nullptr, 10);
    if (vol < 0) vol = 0;
    if (vol > 5) vol = 5;
    OpResult res = lock.setSound((uint8_t)vol);
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "set_switch") {
    // payload.value is one char per switch, '1'/'0': [0]=privacyLock,
    // [1]=resetButton, [2]=passage-mode auto-unlock (optional — an older backend
    // sends only two). They share one frame, so the backend always sends every
    // position up to the last one it means to change.
    OpResult res = lock.setSwitches(op.value);
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "set_lamp") {
    // payload.value is the keypad backlight on-duration in seconds (decimal).
    long secs = strtol(op.value.c_str(), nullptr, 10);
    if (secs < 0) secs = 0;
    if (secs > 0xffff) secs = 0xffff;
    OpResult res = lock.setLampTime((uint16_t)secs);
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "set_sensitivity") {
    // payload.value is the touch-sensitivity level "0".."255" (decimal).
    long level = strtol(op.value.c_str(), nullptr, 10);
    if (level < 0) level = 0;
    if (level > 0xff) level = 0xff;
    OpResult res = lock.setSensitivity((uint8_t)level);
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else if (op.action == "set_param") {
    // payload.value is "id:b0[,b1…]" decimal, e.g. "4:25" = BLE advertising
    // interval 2.5s. Parsed and validated in TTLock::setParam.
    OpResult res = lock.setParam(op.value);
    r.ok = res.success;
    r.error = res.error;
    r.code = res.code;

  } else {
    // ensure_fingerprint / remove_fingerprint — no BLE builder ported yet.
    r.ok = false;
    r.error = "unsupported action: " + op.action;
  }
  return r;
}

// Run every op of one job in a single BLE session, then report.
// ── report delivery ───────────────────────────────────────────────────────────
// A report that fails to land is NOT droppable: for read_access_logs the lock has
// already advanced its unread cursor, so those records exist nowhere else. Park
// it and retry before the next claim. Nothing new is claimed while reports are
// parked — re-running the same job would only make the hole bigger.
// ponytail: RAM only; a reboot with a parked report still loses it. Persist to NVS
// if that ever shows up in practice.
struct ParkedReport {
  std::string lockId;
  std::vector<gw::OpReport> results;
  bool unreachable;
  unsigned long parkedAt;  // millis() — see PARKED_REPORT_MAX_MS
};
static std::vector<ParkedReport> g_parked;
static constexpr size_t MAX_PARKED = 4;
// A report still undeliverable after this long is dropped so claiming resumes:
// a report must never wedge the gateway (a 4xx is dropped on the spot, see
// reportJob; this bounds a backend that 5xx's the same body forever). Same
// outcome as a reboot, and the backend's post-report reconcile re-derives
// whatever a lost result leaves stale.
static constexpr unsigned long PARKED_REPORT_MAX_MS = 10UL * 60UL * 1000UL;

static void deliverReport(const std::string& lockId, std::vector<gw::OpReport> results,
                          bool unreachable = false) {
  if (g_api.reportJob(lockId, results, unreachable)) return;
  if (g_parked.size() >= MAX_PARKED) {
    gw::Log.printf("[api] parked-report queue full — dropping oldest (%s)\n",
                   g_parked.front().lockId.c_str());
    g_parked.erase(g_parked.begin());
  }
  gw::Log.printf("[api] report for %s parked (%u queued)\n", lockId.c_str(),
                 (unsigned)g_parked.size() + 1);
  g_parked.push_back({lockId, std::move(results), unreachable, millis()});
}

// Returns true when nothing is left parked (so claiming is safe).
static bool flushParkedReports() {
  while (!g_parked.empty()) {
    esp_task_wdt_reset();
    const ParkedReport& p = g_parked.front();
    if (g_api.reportJob(p.lockId, p.results, p.unreachable)) {
      gw::Log.printf("[api] parked report for %s cleared\n", p.lockId.c_str());
    } else if (millis() - p.parkedAt < PARKED_REPORT_MAX_MS) {
      return false;
    } else {
      gw::Log.printf("[api] parked report for %s undeliverable for %lu min — dropped\n",
                     p.lockId.c_str(), (millis() - p.parkedAt) / 60000UL);
    }
    g_parked.erase(g_parked.begin());
  }
  return true;
}

static std::vector<gw::OpReport> executeJob(const gw::Job& job,
                                           const std::vector<gw::Sighting>& sightings,
                                           bool& unreachable) {
  gw::Log.printf("[job] lock %s (mac %s) — %u op(s)\n", job.lockId.c_str(), job.mac.c_str(),
                (unsigned)job.ops.size());

  // An adopt job has no credentials yet — initLock runs the default-key handshake.
  const bool isAdopt = !job.ops.empty() && job.ops.front().action == "adopt";

  std::vector<gw::OpReport> results;
  results.reserve(job.ops.size());

  // Pick session credentials: the backend-supplied per-job creds, falling back to
  // any local LOCK_CREDS (offline/bench use). Adopt needs none.
  Credentials creds;
  if (isAdopt) {
    creds.aesKey = defaultAesKey();
    creds.version = LockVersion{};
  } else if (job.creds.present) {
    creds = makeCredsFromJob(job.creds);
  } else if (const LockCred* local = findCreds(job.mac)) {
    creds = makeCreds(*local);
  } else {
    gw::Log.printf("[job] no credentials for %s — skipping\n", job.mac.c_str());
    for (const auto& op : job.ops) {
      gw::OpReport r;
      r.opId = op.opId;
      r.ok = false;
      r.error = "gateway holds no admin credentials for this lock";
      results.push_back(std::move(r));
    }
    return results;
  }

  // Give the radio to BLE for the whole session (connect → ops → disconnect); the
  // destructor hands it back to WiFi on every return path below.
  CoexBtScope coex;

  NimBleTransport transport(job.mac);
  // Reuse the address from this poll's scan so connect() skips its own 8s scan.
  for (const auto& s : sightings) {
    if (normMac(s.mac) == normMac(job.mac)) {
      transport.useKnownAddress(s.addr, s.addrType);
      break;
    }
  }
  TTLock lock(transport, creds);

  // Three attempts, not five: connect() now re-syncs with a fresh advertisement
  // itself (and bails immediately when the lock isn't advertising at all), so the
  // wall-clock budget here is a few seconds instead of the ~45s of BLE-priority
  // radio that used to knock the WiFi station off the air after every doomed job.
  bool connected = false;
  for (int attempt = 1; attempt <= 3 && !connected; attempt++) {
    if (lock.connect()) connected = true;
    else {
      gw::Log.printf("[ble] connect attempt %d failed\n", attempt);
      delay(400);
    }
  }
  if (!connected) {
    // A lock seen in the scan but refusing the connection is usually asleep —
    // many TTLocks only accept a connection for a few seconds after the keypad is
    // touched. The job stays pending and is retried next poll, so touching the
    // lock during a poll lets it connect (this is the common case for adoption).
    if (isAdopt) gw::Log.println("[ble] adopt connect FAILED — wake the lock (touch keypad) and it retries");
    gw::Log.println("[ble] connect FAILED — reporting the lock as unreachable");
    for (const auto& op : job.ops) {
      gw::OpReport r;
      r.opId = op.opId;
      r.ok = false;
      r.error = "BLE connect failed";
      results.push_back(std::move(r));
    }
    // `unreachable` tells the backend this is a TRANSPORT failure — we never spoke
    // to the lock, so none of these ops was actually attempted. It records the
    // error and backs the job off, but doesn't spend the ops' retry budget: an
    // out-of-range or sleeping lock used to park every one of its ops permanently
    // after five such windows.
    unreachable = true;
    return results;
  }

  // NO network traffic between here and disconnect(): the C6's single radio is
  // held at BLE priority (CoexBtScope), so an HTTPS call mid-session starves the
  // BLE link past the lock's supervision timeout and the lock drops us. (This is
  // why the old per-3-ops renewLease killed long batches — the backend now sizes
  // the lease to the op count at claim time instead.)
  size_t ran = 0;
  for (const auto& op : job.ops) {
    // The link can still drop mid-batch (RF fade, lock-side timeout). Executing
    // the remaining ops on a dead connection fails each one in milliseconds and
    // burns their retry budget on a transport problem, so reconnect and carry
    // on; if the lock won't take a fresh connection, stop here and report only
    // what ran — unreported ops stay pending and the next claim resumes them.
    if (!transport.isConnected()) {
      gw::Log.println("[ble] link lost mid-job - reconnecting");
      bool re = false;
      for (int attempt = 1; attempt <= 3 && !re; attempt++) {
        if (lock.connect()) re = true;
        else delay(400);
      }
      if (!re) {
        gw::Log.printf("[ble] reconnect failed - deferring %u op(s) to the next claim\n",
                      (unsigned)(job.ops.size() - ran));
        break;
      }
    }
    esp_task_wdt_reset();  // each op has its own timeouts; a long job is not a hang
    gw::OpReport r = execOp(lock, op, job.mac, job.utcOffsetMinutes);
    // A failure with the link now DOWN is a transport problem, not the lock
    // rejecting the command — TTLocks routinely drop a freshly-established
    // connection before the first write lands (NimBLE rc=7 / ENOTCONN, which
    // surfaced as "GET_AES_KEY timed out" on adoption). Reconnect and run the op
    // once more; only then is the verdict the lock's.
    if (!r.ok && !transport.isConnected()) {
      gw::Log.println("  link dropped under this op - reconnecting and retrying once");
      bool re = false;
      for (int attempt = 1; attempt <= 2 && !re; attempt++) {
        if (lock.connect()) re = true;
        else delay(400);
      }
      if (re) r = execOp(lock, op, job.mac, job.utcOffsetMinutes);
    }
    gw::Log.printf("  [%s] %s%s\n", op.action.c_str(), r.ok ? "OK" : "FAIL ", r.error.c_str());
    results.push_back(std::move(r));
    ran++;
  }
  lock.disconnect();
  return results;
}

static void runJob(const gw::Job& job, const std::vector<gw::Sighting>& sightings) {
  bool unreachable = false;
  auto results = executeJob(job, sightings, unreachable);
  // Destroy BLE session buffers and restore balanced radio priority before TLS.
  deliverReport(job.lockId, std::move(results), unreachable);
}

// ── lifecycle ────────────────────────────────────────────────────────────────

void setup() {
  gw::Log.begin(115200);
  gw::otaGuardBegin();  // first: arms the rollback deadline for an unconfirmed image
#ifdef OTA_SELFTEST_CRASH
  // Build flag used by functions/ota-e2e.mjs to publish a deliberately broken image
  // and prove the fleet rolls it back. Never set in a real build.
  gw::Log.println("[ota] OTA_SELFTEST_CRASH — aborting on purpose");
  delay(100);
  abort();
#endif
  // Capture the ESP-IDF logger too — NimBLE's "status=574" / "rc=7" lines are the
  // ones that actually explain a BLE failure, and they don't go through Print.
  gw::installIdfLogCapture();
  WiFi.onEvent(onWifiDisconnected, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  WiFi.onEvent(onWifiLostIp, ARDUINO_EVENT_WIFI_STA_LOST_IP);
  delay(300);
  gw::Log.println();
  gw::Log.println("=== Keyper access-control gateway (fleet mode) ===");
  gw::Log.printf("[boot] reset reason %d, free heap %u, minimum heap %u\n",
                 (int)esp_reset_reason(), (unsigned)ESP.getFreeHeap(),
                 (unsigned)ESP.getMinFreeHeap());
  // Identity: WiFi MAC by default, config.h GATEWAY_ID if overridden. Set it before
  // any API call so every request (and the fleet doc keyed on it) uses this id.
  gw::setGatewayId(resolveGatewayId());
  gw::Log.printf("gateway id: %s  fw: %s\n", gw::gatewayId().c_str(), FW_VERSION);
  if (sizeof(LOCK_CREDS) == 0) {
    gw::Log.println("[info] LOCK_CREDS empty — using backend-supplied per-job credentials");
  }

  // Networks come from NVS only (portal-provisioned + the backend's /wifi list).
  size_t loaded = loadNetworksFromNvs();
  if (loaded) gw::Log.printf("[wifi] loaded %u persisted network(s) from NVS\n", (unsigned)loaded);
  else gw::Log.println("[wifi] no persisted networks — provisioning portal will open");
#ifdef FLASH_WIFI_SSID
  // ./flash.sh --ssid/--pass baked a network into this image: seed it into NVS
  // on a fresh device so the portal's WiFi step is skipped. Never overrides
  // already-provisioned networks (portal or backend /wifi list).
  if (g_networks.empty()) {
    gw::WifiNet w;
    w.ssid = FLASH_WIFI_SSID;
    w.password = FLASH_WIFI_PASS;
    g_networks.push_back(w);
    saveNetworksToNvs();
    gw::Log.printf("[wifi] seeded flashed-in network \"%s\"\n", w.ssid.c_str());
  }
#endif

  // Same idea for the poll cadence: prefer whatever the backend last pushed
  // over the config.h boot defaults.
  if (loadGatewayConfigFromNvs()) {
    gw::Log.printf("[config] loaded persisted poll=%ums from NVS\n", (unsigned)g_pollIntervalMs);
  }
  applyAntenna();  // before the first WiFi/BLE radio use
  ledsOff();
  // Before the portal check: a gateway stuck in setup mode must be resettable too.
  if (RESET_BUTTON_PIN >= 0) xTaskCreate(resetButtonTask, "reset_btn", 4096, nullptr, 1, nullptr);
  // Nothing provisioned (no API key or no network in NVS) — hand over to the
  // captive portal; it reboots once saved. A provisioned gateway whose network is
  // out of range just keeps retrying in loop() (an AP that is rebooting, or a
  // transient miss on the first scan, must not drop us into setup mode). A
  // gateway moved to a new site: hold BOOT 5s (resetButtonTask) or ./flash.sh --erase.
  if (gw::standalone() && gw::activeServer().key.empty()) {
    // Never pair a missing or damaged standalone profile with the legacy key.
    gw::Log.println("[server] missing standalone profile, hold BOOT 2–4s for Firebase");
    while (!returnToFirebase || !gw::selectServer(false)) delay(100);
    ESP.restart();
  }
  if (gw::activeServer().key.empty() || g_networks.empty()) {
    gw::Log.println(g_networks.empty() ? "[wifi] no networks configured — starting setup portal"
                                       : "[api] no API key provisioned — starting setup portal");
    gw::runProvisioningPortal();  // never returns
  }
  // Task watchdog on the loop task from here on (the portal above never returns and
  // has its own loop). Generous: a job runs several BLE ops back to back, each with
  // its own timeouts, and is fed per op (runJob) and per OTA chunk (downloadAndFlash).
  // A genuine hang (no yield for TASK_WDT_S) panics → reset → and, if this image
  // was unconfirmed, the bootloader rolls it back.
  {
    esp_task_wdt_config_t wdt = {.timeout_ms = TASK_WDT_S * 1000, .idle_core_mask = 0, .trigger_panic = true};
    esp_task_wdt_add(nullptr);  // subscribe first: reconfigure resets subscribers' timers
    esp_task_wdt_reconfigure(&wdt);
  }
  gw::mesh::boot();
  if (!gw::mesh::satellite()) {
    for (int i = 0; i < 3 && !wifiUp(); i++) wifiConnect();
    maybeSyncTime();
  }
  NimBLEDevice::init("keyper-gw");
  // Max TX for weak/distant locks: +20 dBm on C3/C6; classic WROOM rejects >9 and keeps 9.
  if (!NimBLEDevice::setPower(20)) NimBLEDevice::setPower(9);
}

static bool serviceNetwork() {
  // Only between jobs: never interrupt a lock session or abandon its report.
  if (gw::takeNetworkRecovery()) {
    gw::Log.println("[wifi] sustained API transport failures — cycling radio");
    g_wifiDropped = true;
    gw::mesh::stopRadio();
    WiFi.disconnect(true, true);
    WiFi.mode(WIFI_OFF);
    delay(300);
  }
  // wifiUp(), not WiFi.status(): a re-associated station with no route reports
  // WL_CONNECTED, and every call below would spend a TLS handshake failing on it.
  if (!wifiUp()) {
    gw::mesh::stopRadio();
    g_lastConfigFetch = 0;
    gw::discardApiConnection();
    gw::serviceMqtt(false);
  }
  if (!wifiUp() && !wifiConnect()) {
    delay(LOOP_TICK_MS);
    return false;
  }
  maybeSyncTime();  // TLS certificate verification needs a valid clock
  if (!gw::wakePending() && !gw::mesh::forwardPending()) {
    maybeRefreshWifi();
    maybeRefreshGatewayConfig();
    if (!wifiUp()) return false;  // config may have changed the antenna or IP
    maybeCheckOta();
  }
  gw::serviceMqtt(wifiUp() && g_timeSynced);

  if (g_timeSynced && (!gw::wakePending() || gw::mesh::forwardPending())) gw::mesh::service();
  return true;
}

void loop() {
  esp_task_wdt_reset();
  if (wifiUp() && g_timeSynced && returnToFirebase.exchange(false) && gw::standalone()) {
    if (g_parked.empty()) gw::processServerOp("switch_firebase");
    else gw::Log.println("[server] return blocked by unsent reports, retry when clear");
  }
  if (gw::mesh::satellite()) {
    // No AP association, WiFi recovery, direct HTTPS, MQTT or OTA on a leaf.
    // The authenticated relay supplies UTC with each response.
    gw::mesh::pollWake();
    if (!gw::wakePending()) maybeRefreshGatewayConfig();
    g_timeSynced = time(nullptr) > 1609459200;
  } else if (!serviceNetwork()) return;

  // Keep discovery independent of notifications. A wake never refreshes stale
  // RSSI in Firestore, but cached BLE addresses avoid scanning to connect.
  static unsigned long lastPoll = 0;
  static std::vector<gw::Sighting> sightings;
  const uint32_t interval = gw::mqttSubscribed() ? 60000 : g_pollIntervalMs;
  static bool drain = false;
  bool wake = gw::takeWake() || drain;
  drain = false;
  if (wake || lastPoll == 0 || millis() - lastPoll >= interval) {
    if (!wake) {
      auto scanned = gw::scanLocks(BLE_SCAN_SECONDS);
      wake = gw::takeWake();  // may have interrupted the scan
      if (!wake) {
        sightings = std::move(scanned);
        lastPoll = millis();
        gw::Log.printf("[scan] %u TTLock(s) in range\n", (unsigned)sightings.size());
        for (const auto& s : sightings) gw::Log.printf("  %s  %d dBm\n", s.mac.c_str(), s.rssi);
      }
    }
    if (ESP.getMaxAllocHeap() < TLS_MIN_ALLOC) gw::pauseMqtt();
    if (!flushParkedReports()) {
      gw::pauseMqtt();
      gw::Log.println("[api] parked report(s) still undeliverable — skipping claim this poll");
      maybeUploadLogs();
      delay(LOOP_TICK_MS);
      return;
    }
    std::vector<gw::Job> jobs;
    std::vector<std::string> gwOps;
    const std::vector<gw::Sighting> empty;
    gw::Log.printf("[api] %s /jobs (mqtt=%u)\n", wake ? "wake" : "poll", gw::mqttSubscribed());
    if (g_api.pollJobs(wake ? empty : sightings, jobs, gwOps, wake, gw::mqttSubscribed())) {
      if (gw::mesh::satellite()) g_timeSynced = time(nullptr) > 1609459200;
      gw::otaConfirm();  // WiFi + TLS + auth + backend all work on this image: keep it
      gw::Log.printf("[api] claimed %u job(s)\n", (unsigned)jobs.size());
      // 3. Execute each claimed job over BLE and report, then any ops aimed at
      //    this gateway itself (a reboot must not abandon a just-claimed lease).
      for (const auto& job : jobs) runJob(job, sightings);
      handleGatewayOps(gwOps, g_parked.empty());
      // A burst of notifications coalesces into one flag but each claim leases
      // only one lock. Check once more after work until the queue is empty.
      drain = !jobs.empty() && (gw::mqttSubscribed() || gw::mesh::satellite());
    } else {
      gw::pauseMqtt();
      if (gw::mesh::satellite()) g_lastConfigFetch = 0;
      if (wake) lastPoll = 0;
    }
  }

  // 4. Ship the buffered log to the portal (gateways/{id}/logs), so a deployed
  //    gateway's serial log is readable without a cable. Kept OUT of the job path
  //    above: this runs between BLE sessions, never during one.
  if (!gw::wakePending()) maybeUploadLogs();

  if (!drain) gw::waitForWake((gw::mesh::relay() || gw::mesh::satellite()) ? 25 : LOOP_TICK_MS);
}
