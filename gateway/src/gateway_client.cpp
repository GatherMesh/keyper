#include "gateway_client.h"
#include "network_health.h"
#include <esp_system.h>

#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <Update.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>

#include "config.h"
#include "gwlog.h"
#include "ota_guard.h"
#include <esp_task_wdt.h>
#include <Preferences.h>
#include <memory>
#include <string_view>

#include "provision.h"
#include "server_profile.h"
#include "mqtt_wake.h"
#include "mesh.h"
#include "mesh_protocol.h"

// Build target, normally injected by platformio build_flags (see platformio.ini).
// The fallback keeps a hand-built firmware compiling; it scopes the OTA catalog, so
// it must match the board key you publish under (config: firmware/<board>__<ver>).
#ifndef FW_BOARD
#define FW_BOARD "esp32-wroom"
#endif

namespace gw {

// A misconfigured build must never put the bearer key or lock secrets on HTTP.
static_assert(std::string_view(GATEWAY_API_BASE).substr(0, 8) == "https://",
              "GATEWAY_API_BASE must use HTTPS");

// Attach the ESP-IDF system roots without resetting the global bundle while
// MQTT is using it. Both API and OTA carry the same bearer key as MQTT.
class VerifiedClient : public WiFiClientSecure {
 public:
  explicit VerifiedClient(const ServerProfile& profile = activeServer()) {
    if (!profile.ca.empty()) {
      setCACert(profile.ca.c_str());
      return;
    }
    attach_ssl_certificate_bundle(sslclient.get(), true);
    _use_ca_bundle = true;
  }
};

static NetworkHealth networkHealth;
bool takeNetworkRecovery() { return networkHealth.takeRecovery(millis()); }

// ── Gateway identity ─────────────────────────────────────────────────────────
// Runtime `X-Gateway-Id` (see setGatewayId). Seeded to the config.h macro so a
// build that never calls the setter behaves exactly as before.
static std::string g_gatewayId = GATEWAY_ID;

void setGatewayId(const std::string& id) {
  if (!id.empty()) g_gatewayId = id;
}
const std::string& gatewayId() { return g_gatewayId; }
std::string staticIpActive;

// Bearer key: set on the captive setup portal (NVS) — nothing is baked into the
// image, so one build serves every tenant. Read once and cached.
const std::string& apiKey() {
  return activeServer().key;
}

// ── HTTP plumbing ────────────────────────────────────────────────────────────

static std::string uptimeStr() {
  unsigned long s = millis() / 1000;
  unsigned long d = s / 86400, h = (s % 86400) / 3600, m = (s % 3600) / 60;
  char buf[32];
  if (d) snprintf(buf, sizeof(buf), "%lud %02luh", d, h);
  else snprintf(buf, sizeof(buf), "%luh %02lum", h, m);
  return buf;
}

// Only the main loop uses the API. Keep one verified connection to its fixed
// origin on the C6. HTTPClient must be destroyed before the underlying socket.
struct ApiConnection {
  VerifiedClient secure;
  HTTPClient http;
  uint32_t idleSince = 0;
};
static std::unique_ptr<ApiConnection> idleApi;
// Cover a subscribed gateway's 60 s poll cycle plus its 8 s discovery scan.
// This only extends reuse of an existing socket, without periodic pings.
static constexpr uint32_t API_IDLE_LIMIT_MS = 75000;
void discardApiConnection() { idleApi.reset(); }

// One request. Returns the HTTP status (or <0 on transport failure); body in out.
static int https(const char* method, const std::string& path, std::string_view body,
                 String& out, const char* satellite = nullptr) {
  std::string url = activeServer().base + path;
  bool reuse = false;
#if CONFIG_IDF_TARGET_ESP32C6
  reuse = mqttSubscribed();
#endif
  if (idleApi && (!reuse || millis() - idleApi->idleSince >= API_IDLE_LIMIT_MS ||
                  !idleApi->secure.connected() || idleApi->secure.available() != 0))
    discardApiConnection();
  auto conn = std::move(idleApi);
  if (!conn) conn = std::make_unique<ApiConnection>();
  auto& http = conn->http;
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  if (!http.begin(conn->secure, url.c_str())) {
    networkHealth.record(-1, millis());
    return -1;
  }
  if (ESP.getMaxAllocHeap() < 48000)  // mbedTLS needs ~45KB; say so when it's the cause
    gw::Log.printf("[api] heap tight before TLS: free %u, max block %u\n",
                  (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMaxAllocHeap());

  http.addHeader("Content-Type", "application/json");
  http.addHeader("Authorization", String("Bearer ") + apiKey().c_str());
  http.addHeader("X-Gateway-Id", satellite ? satellite : g_gatewayId.c_str());
  if (satellite) http.addHeader("X-Mesh-Relay", g_gatewayId.c_str());
  if (path == "/gateway-config") http.addHeader("X-Keyper-Mesh", "2");

  int code;
  if (strcmp(method, "GET") == 0) {
    code = http.GET();
  } else {
    // POST from the buffer directly — String(body.c_str()) made a full second copy
    // of the payload, which on a big log batch was part of the heap spike that
    // OOM-aborted the WROOM. The cast is safe: HTTPClient only reads the buffer.
    code = http.POST(reinterpret_cast<uint8_t*>(const_cast<char*>(body.data())), body.size());
  }
  // Keep the native String: converting to std::string held two full responses
  // beside the TLS buffers (15 KB each on a five-lock poll).
  if (satellite && code == 200 && http.getSize() > mesh::maxBody) code = 502;
  if (code == 200) out = http.getString();
  // Never replay an ambiguous POST on a broken socket. Keep only fully
  // consumed, length-delimited responses and leave headroom for BLE.
  const bool complete = code == 200 && http.getSize() >= 0 &&
                        out.length() == static_cast<size_t>(http.getSize());
  http.end();
  if (reuse && complete && conn->secure.connected() && ESP.getFreeHeap() > 96000 &&
      ESP.getMaxAllocHeap() >= 48000) {
    conn->idleSince = millis();
    idleApi = std::move(conn);
  }
  networkHealth.record(code, millis());
  if (satellite || standalone()) return code;  // Never erase the Firebase key on a test server 401.
  // A 401 is the backend saying THIS key is dead (revoked, mistyped, wrong
  // tenant). No amount of polling fixes it, so after a few in a row drop the key
  // — only the key, the WiFi list stays — and reboot: setup() then opens the
  // captive portal, where someone on site pastes a fresh one. Three, not one:
  // a deploy or emulator restart can 401 a request mid-flight.
  static uint8_t unauthorized = 0;
  if (code == 401) {
    if (++unauthorized >= 3) {
      gw::Log.printf("[api] %s %s -> 401 x%u: API key rejected — dropping it, rebooting into the setup portal\n",
                     method, path.c_str(), unauthorized);
      Preferences p;
      p.begin("keyper", false);
      // A newly provisioned Firebase tenant must not inherit the old tenant's server.
      if (p.isKey("server1") && !p.remove("server1")) return code;
      p.remove("apikey");
      p.end();
      delay(200);
      ESP.restart();
    }
  } else if (code > 0) {
    unauthorized = 0;
  }
  return code;
}

// A probe always owns a fresh TLS socket. It cannot reuse a Firebase connection,
// apply the other server's config or trip the active profile's 401 handling.
static bool probeServer(const ServerProfile& target) {
  if (!validProfile(target) || target.base == activeServer().base || target.key == apiKey())
    return false;
  discardApiConnection();
  serviceMqtt(false);
  for (bool jobs : {false, true}) {
    esp_task_wdt_reset();
    VerifiedClient secure(target);
    HTTPClient http;
    http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
    const auto url = target.base + (jobs ? "/jobs" : "/gateway-config");
    if (!http.begin(secure, url.c_str())) return false;
    http.addHeader("Authorization", String("Bearer ") + target.key.c_str());
    http.addHeader("X-Gateway-Id", g_gatewayId.c_str());
    http.addHeader("X-Keyper-Probe", "1");
    http.addHeader("Content-Type", "application/json");
    int status = jobs ? http.POST(String(R"({"profileProbe":true,"sightings":[]})")) : http.GET();
    if (status != 200 || http.getSize() > 4096) return false;
    JsonDocument doc;
    if (deserializeJson(doc, http.getString())) return false;
    // Require explicit support before POSTing anything to a legacy job server.
    if (!jobs) {
      if (doc["serverProfiles"] != 1 || !doc["pollIntervalMs"].is<uint32_t>() ||
          doc["pollIntervalMs"] == 0) return false;
    } else if (doc["profileProbe"] != true || doc["gatewayId"] != g_gatewayId ||
               !doc["jobs"].is<JsonArray>() || doc["jobs"].size() || doc["gatewayOps"].size()) {
      return false;
    }
  }
  return true;
}

void processServerOp(const std::string& op) {
  if (mesh::satellite() || mesh::relay() || otaPending()) {
    Log.println("[server] switch refused: use direct WiFi and confirm firmware first");
    return;
  }
  ServerProfile target;
  bool save = false;
  std::string requestId;
  if (op == "switch_firebase" && standalone()) {
    target = {GATEWAY_API_BASE, provisionedApiKey(), ""};
  } else if (op == "server_profile" && !standalone()) {
    String response;
    if (https("POST", "/server-profile", "{}", response) != 200) {
      Log.println("[server] profile request unavailable or expired");
      return;
    }
    JsonDocument doc;
    if (deserializeJson(doc, response)) return;
    requestId = doc["id"] | "";
    if (requestId.empty() || requestId.size() > 64) return;
    if (doc["action"] == "test") {
      target = {doc["base"] | "", doc["key"] | "", doc["ca"] | ""};
      save = true;
    } else if (doc["action"] != "switch" || !loadStandalone(target) ||
               doc["base"] != target.base) {
      Log.println("[server] saved profile does not match request");
      return;
    }
  } else {
    return;
  }
  bool ok = probeServer(target);
  if (ok) ok = save ? saveStandalone(target) : selectServer(!standalone());
  if (!requestId.empty()) {
    JsonDocument result;
    result["id"] = requestId;
    result["ok"] = ok;
    std::string payload;
    serializeJson(result, payload);
    String ignored;
    https("POST", "/server-profile", payload, ignored);
  }
  if (!ok) {
    Log.println("[server] check or storage failed, staying on current server");
  } else if (save) {
    Log.println("[server] profile verified and saved");
  } else {
    Log.println("[server] target verified, switching");
    delay(150);
    ESP.restart();
  }
}

static int request(const char* method, const std::string& path, const std::string& body,
                   String& out) {
  if (mesh::satellite()) return mesh::request(path, body, out);
  return https(method, path, body, out);
}

int mesh::forward(const char* id, const char* path, std::string_view body, String& out) {
  return https(strcmp(path, "/gateway-config") == 0 ? "GET" : "POST", path, body, out, id);
}

// Pull epoch SECONDS out of a Firestore-serialised Timestamp (`{_seconds,...}` or
// `{seconds,...}`), a bare number, or null. Returns 0 when absent.
static long long epochSeconds(JsonVariantConst v) {
  if (v.isNull()) return 0;
  if (v.is<JsonObjectConst>()) {
    JsonObjectConst o = v.as<JsonObjectConst>();
    if (o["_seconds"].is<long long>()) return o["_seconds"].as<long long>();
    if (o["seconds"].is<long long>()) return o["seconds"].as<long long>();
    return 0;
  }
  if (v.is<long long>()) return v.as<long long>();
  return 0;
}

// payload.value may be a JSON string (passcode/fingerprint) or a number (card).
static std::string valueStr(JsonVariantConst v) {
  if (v.is<const char*>()) return v.as<const char*>();
  if (v.is<long long>()) return std::to_string(v.as<long long>());
  if (v.is<double>()) return std::to_string((long long)v.as<double>());
  return "";
}

// ── Endpoints ────────────────────────────────────────────────────────────────

bool GatewayClient::pollJobs(const std::vector<Sighting>& sightings, std::vector<Job>& jobsOut,
                             std::vector<std::string>& gatewayOpsOut, bool wake, bool mqttConnected) {
  JsonDocument doc;
  if (wake) doc["wake"] = true;
  JsonArray arr = doc["sightings"].to<JsonArray>();
  for (const auto& s : sightings) {
    JsonObject o = arr.add<JsonObject>();
    o["mac"] = s.mac;
    o["rssi"] = s.rssi;
    if (!s.name.empty()) o["name"] = s.name;  // lets the backend key MAC↔advertised name
    if (s.settingMode >= 0) o["settingMode"] = s.settingMode == 1;  // adoptable (no admin yet)?
  }
  JsonObject g = doc["gateway"].to<JsonObject>();
  g["mqttConnected"] = mqttConnected;
  g["serverProfile"] = standalone() ? "standalone" : "firebase";
  g["standaloneBase"] = standaloneBase();
  g["rssi"] = WiFi.RSSI();
  g["ssid"] = WiFi.SSID().c_str();
  g["bssid"] = WiFi.BSSIDstr().c_str();
  g["mac"] = WiFi.macAddress().c_str();
  g["ip"] = WiFi.localIP().toString().c_str();
  g["fw"] = FW_VERSION;
  g["board"] = FW_BOARD;  // scopes the OTA catalog + version dropdown to this build target
  g["uptime"] = uptimeStr();
  mesh::telemetry(g);
  g["resetReason"] = (int)esp_reset_reason();
  g["heapMin"] = ESP.getMinFreeHeap();
  g["heap"] = ESP.getFreeHeap();          // free bytes — watch this sag after BLE sessions
  g["heapBlock"] = ESP.getMaxAllocHeap();  // largest free block; TLS needs ~45KB of it
  std::string name = provisionedName();
  if (!name.empty()) g["name"] = name;  // set via the captive setup portal
  g["staticIp"] = staticIpActive;  // "" = DHCP
  // A previous OTA rolled back to this image: say which version failed so the
  // backend can unpin it and the admin can see it (see ota_guard.h).
  const std::string otaFailed = otaFailedVersion();
  if (!otaFailed.empty()) g["otaFailed"] = otaFailed;

  std::string body;
  body.reserve(measureJson(doc));
  serializeJson(doc, body);
  doc.clear();  // Release the JSON tree before TLS allocates its buffers.
  String resp;
  int code = request("POST", "/jobs", body, resp);
  if (code != 200) {
    gw::Log.printf("[api] POST /jobs -> %d\n", code);
    return false;
  }

  std::string().swap(body);
  JsonDocument rd;
  if (deserializeJson(rd, resp) || !rd["jobs"].is<JsonArray>() ||
      (!rd["gatewayOps"].isNull() && !rd["gatewayOps"].is<JsonArray>())) {
    gw::Log.println("[api] /jobs: invalid response");
    return false;
  }
  jobsOut.reserve(jobsOut.size() + rd["jobs"].size());
  // Ops for the gateway itself (reboot / check_config) — see main.cpp handleGatewayOps.
  for (JsonVariantConst v : rd["gatewayOps"].as<JsonArrayConst>()) {
    const char* a = v.as<const char*>();
    if (a && *a) gatewayOpsOut.push_back(a);
  }
  for (JsonObjectConst j : rd["jobs"].as<JsonArrayConst>()) {
    Job job;
    job.lockId = j["lockId"] | "";
    job.mac = j["mac"] | "";
    if (job.lockId.empty() || job.mac.empty() || !j["ops"].is<JsonArrayConst>() ||
        j["ops"].size() == 0) return false;
    job.attempt = j["attempt"] | 0;
    // Old backends omit this field; zero is a valid offset (UTC), not a fallback.
    job.utcOffsetMinutes = j["utcOffsetMinutes"] | LOCK_TZ_OFFSET_MINUTES;
    if (job.utcOffsetMinutes < -840 || job.utcOffsetMinutes > 840) return false;
    // The lock's admin credentials (null for an unadopted lock's adopt job).
    JsonVariantConst creds = j["creds"];
    if (!creds.isNull()) {
      job.creds.present = true;
      job.creds.aesKeyHex = creds["aesKeyHex"] | "";
      if (job.creds.aesKeyHex.size() != 32 ||
          job.creds.aesKeyHex.find_first_not_of("0123456789abcdefABCDEF") != std::string::npos ||
          !creds["adminPs"].is<uint32_t>() || !creds["unlockKey"].is<uint32_t>()) return false;
      job.creds.adminPs = creds["adminPs"].as<uint32_t>();
      job.creds.unlockKey = creds["unlockKey"].as<uint32_t>();
      job.creds.protocolType = creds["protocolType"] | 5;
      job.creds.subVersion = creds["subVersion"] | 3;
      job.creds.scene = creds["scene"] | 1;
      job.creds.groupId = creds["groupId"] | 1;
      job.creds.orgId = creds["orgId"] | 1;
    }
    job.ops.reserve(j["ops"].size());
    for (JsonObjectConst op : j["ops"].as<JsonArrayConst>()) {
      OpItem item;
      item.opId = op["opId"] | "";
      item.credId = op["credId"] | "";
      item.action = op["action"] | "";
      if (item.opId.empty() || item.action.empty()) return false;
      item.validFromOffsetMinutes = job.utcOffsetMinutes;
      item.validToOffsetMinutes = job.utcOffsetMinutes;
      // op.ttlockId is the lock's MAC (informational) — deletes use payload.value instead.
      JsonVariantConst payload = op["payload"];
      if (!payload.isNull()) {
        item.value = valueStr(payload["value"]);
        item.validFrom = epochSeconds(payload["validFrom"]);
        item.validTo = epochSeconds(payload["validTo"]);
        item.validFromOffsetMinutes = payload["validFromOffsetMinutes"] | job.utcOffsetMinutes;
        item.validToOffsetMinutes = payload["validToOffsetMinutes"] | job.utcOffsetMinutes;
        JsonVariantConst cyc = payload["cycle"];
        if (!cyc.isNull()) {
          for (JsonVariantConst d : cyc["days"].as<JsonArrayConst>())
            item.cycleDays.push_back((uint8_t)d.as<int>());
          item.cycleStart = (uint16_t)(cyc["start"] | 0);
          item.cycleEnd = (uint16_t)(cyc["end"] | 0);
        }
      }
      job.ops.push_back(std::move(item));
    }
    jobsOut.push_back(std::move(job));
  }
  otaClearFailed();  // the backend acknowledged this poll
  return true;
}

bool GatewayClient::reportJob(const std::string& lockId, const std::vector<OpReport>& results,
                              bool unreachable) {
  JsonDocument doc;
  doc["lockId"] = lockId;
  if (unreachable) doc["unreachable"] = true;
  JsonArray arr = doc["results"].to<JsonArray>();
  for (const auto& r : results) {
    JsonObject o = arr.add<JsonObject>();
    o["opId"] = r.opId;
    o["ok"] = r.ok;
    if (r.ok) {
      if (!r.ttlockId.empty()) o["result"]["ttlockId"] = r.ttlockId;
      if (r.battery >= 0) o["result"]["battery"] = r.battery;
      if (r.hasPassage) {
        o["result"]["passageRaw"] = r.passageRaw;
        JsonArray pw = o["result"]["passage"].to<JsonArray>();
        for (const auto& e : r.passage) {
          JsonObject w = pw.add<JsonObject>();
          w["type"] = e.type;
          w["days"] = e.weekOrDay;
          w["month"] = e.month;
          w["start"] = e.startH * 60 + e.startM;  // minutes of day, as the SDK models it
          w["end"] = e.endH * 60 + e.endM;
        }
      }
      if (!r.cards.empty()) {
        JsonArray cardsArr = o["result"]["cards"].to<JsonArray>();
        for (const auto& c : r.cards) cardsArr.add(c);
      }
      if (!r.passcodes.empty()) {
        JsonArray pcArr = o["result"]["passcodes"].to<JsonArray>();
        for (const auto& p : r.passcodes) {
          JsonObject e = pcArr.add<JsonObject>();
          e["code"] = p.code;
          e["type"] = p.type;
        }
      }
      // read_access_logs: always emit the array — an empty one means "nothing new",
      // which the backend must still treat as a successful pull.
      if (r.hasRecords) {
        JsonArray recArr = o["result"]["records"].to<JsonArray>();
        for (const auto& a : r.records) {
          JsonObject e = recArr.add<JsonObject>();
          e["at"] = a.at;
          e["type"] = a.type;
          if (!a.who.empty()) e["who"] = a.who;
          if (a.battery >= 0) e["battery"] = a.battery;
          if (a.recordId) e["recordId"] = a.recordId;
        }
        if (r.moreRecords) o["result"]["more"] = true;
      }
      // Adopt result: hand the lock's freshly-minted admin credentials back so the
      // backend can store them (lockSecrets/{mac}).
      if (r.hasCreds) {
        JsonObject res = o["result"].to<JsonObject>();
        res["ttlockId"] = r.ttlockId;
        res["aesKeyHex"] = r.aesKeyHex;
        res["adminPs"] = r.adminPs;
        res["unlockKey"] = r.unlockKey;
        res["protocolType"] = r.protocolType;
        res["subVersion"] = r.subVersion;
        res["scene"] = r.scene;
        res["groupId"] = r.groupId;
        res["orgId"] = r.orgId;
      }
      if (!r.features.empty()) o["result"]["features"] = r.features;
    } else {
      o["error"] = r.error;
      if (r.code >= 0) o["code"] = r.code;
    }
  }
  std::string body;
  body.reserve(measureJson(doc));
  serializeJson(doc, body);
  doc.clear();  // Release the JSON tree before TLS allocates its buffers.
  String resp;
  int code = request("POST", "/jobs/report", body, resp);
  // A negative code is a transport failure (no socket / TLS handshake), seen right
  // after a long BLE session when the radio and heap haven't settled. Retry a few
  // times before giving up — the caller parks the report if we still can't land it.
  for (int i = 0; i < 3 && code < 0; i++) {
    gw::Log.printf("[api] POST /jobs/report -> %d (max block %u), retry %d\n", code,
                   (unsigned)ESP.getMaxAllocHeap(), i + 1);
    delay(700 * (i + 1));
    code = request("POST", "/jobs/report", body, resp);
  }
  if (code != 200) {
    gw::Log.printf("[api] POST /jobs/report -> %d\n", code);
    // A 4xx is the backend's final word on THIS body — the lock was forgotten
    // (404) or the lease is gone (409) — so no retry can ever land it. Say it was
    // consumed: a parked report blocks every claim (and the heartbeat) on this
    // gateway until it delivers, which for a final answer meant forever.
    // 408/429 are the transient exceptions and stay retryable.
    return code >= 400 && code < 500 && code != 408 && code != 429;
  }
  return true;
}

// Append `s` to `out` as a JSON string literal (quotes + escaping). Log lines
// routinely contain '"' (e.g. joining "MTCC Guest") and can contain '\', so a raw
// concat would emit invalid JSON the backend rejects — escaping is mandatory.
static void appendJsonString(std::string& out, const std::string& s) {
  out += '"';
  for (char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if ((unsigned char)c < 0x20) {
          char u[8];
          snprintf(u, sizeof(u), "\\u%04x", (unsigned char)c);
          out += u;
        } else {
          out += c;
        }
    }
  }
  out += '"';
}

bool GatewayClient::uploadLogs(const std::vector<std::string>& lines) {
  if (lines.empty()) return true;
  // Build the body by hand into ONE reserved string. The old ArduinoJson path held
  // the whole batch a SECOND time in the document's pool while serializing; with
  // the BLE trace on, that heap spike overran the WROOM and aborted (OOM inside
  // serializeJson — decoded from the crash backtrace). This keeps a single copy.
  size_t est = 16;
  for (const auto& l : lines) est += l.size() + 8;  // quotes + comma + escape slack
  std::string body;
  body.reserve(est);
  body += "{\"lines\":[";
  for (size_t i = 0; i < lines.size(); i++) {
    if (i) body += ',';
    appendJsonString(body, lines[i]);
  }
  body += "]}";
  String resp;
  int code = request("POST", "/gateway-logs", body, resp);
  if (code != 200) {
    // Don't log the failure through gw::Log — the buffer we just failed to ship is
    // where it would land, so a persistent failure would feed on itself. Serial only.
    Serial.printf("[api] POST /gateway-logs -> %d\n", code);
    return false;
  }
  return true;
}

bool GatewayClient::renewLease(const std::string& lockId) {
  JsonDocument doc;
  doc["lockId"] = lockId;
  std::string body;
  body.reserve(measureJson(doc));
  serializeJson(doc, body);
  doc.clear();  // Release the JSON tree before TLS allocates its buffers.
  String resp;
  int code = request("POST", "/jobs/renew", body, resp);
  return code == 200;
}

bool GatewayClient::fetchWifi(std::vector<WifiNet>& netsOut) {
  String resp;
  int code = request("GET", "/wifi", "", resp);
  if (code != 200) {
    gw::Log.printf("[api] GET /wifi -> %d\n", code);
    return false;
  }
  JsonDocument rd;
  if (deserializeJson(rd, resp)) return false;
  for (JsonObjectConst n : rd["networks"].as<JsonArrayConst>()) {
    WifiNet w;
    w.ssid = n["ssid"] | "";
    w.password = n["password"] | "";
    w.mode = n["mode"] | "all";
    for (JsonVariantConst b : n["bssids"].as<JsonArrayConst>()) {
      const char* m = b.as<const char*>();
      if (m && *m) w.bssids.push_back(m);
    }
    if (!w.ssid.empty()) netsOut.push_back(w);
  }
  return true;
}

bool GatewayClient::fetchGatewayConfig(GatewayRuntimeConfig& cfgOut) {
  String resp;
  int code = request("GET", "/gateway-config", "", resp);
  if (code != 200) {
    gw::Log.printf("[api] GET /gateway-config -> %d\n", code);
    return false;
  }
  JsonDocument rd;
  if (deserializeJson(rd, resp)) return false;
  if (rd["mesh"].is<JsonObjectConst>()) mesh::configure(rd["mesh"]);
  cfgOut.mqttEndpoint = rd["mqtt"]["endpoint"] | "";
  cfgOut.mqttClientId = rd["mqtt"]["clientId"] | "";
  cfgOut.mqttPort = 443;
  cfgOut.mqttPassword.clear();
  if (rd["mqtt"]["host"].is<const char*>()) {
    cfgOut.mqttPassword = rd["mqtt"]["password"] | "";
    cfgOut.mqttPort = rd["mqtt"]["port"].as<uint16_t>();
    cfgOut.mqttEndpoint = (!cfgOut.mqttPassword.empty() && cfgOut.mqttPort && !cfgOut.mqttClientId.empty())
        ? rd["mqtt"]["host"].as<const char*>() : "";
  }
  cfgOut.pollIntervalMs = rd["pollIntervalMs"] | 0;
  cfgOut.bleTxLog = rd["bleTxLog"] | false;
  if (rd["staticIp"].is<const char*>()) {
    cfgOut.hasStaticIp = true;
    cfgOut.staticIp = rd["staticIp"].as<const char*>();
  }
  if (rd["staticAfterFirstIp"].is<bool>()) {
    cfgOut.hasStaticAfterFirstIp = true;
    cfgOut.staticAfterFirstIp = rd["staticAfterFirstIp"].as<bool>();
  }
  if (rd["antenna"].is<const char*>()) {
    cfgOut.hasAntennaExternal = true;
    cfgOut.antennaExternal = strcmp(rd["antenna"].as<const char*>(), "external") == 0;
  }
  cfgOut.fwTarget = rd["fwTarget"] | "";
  return cfgOut.pollIntervalMs > 0;
}

// ── OTA ──────────────────────────────────────────────────────────────────────

bool GatewayClient::checkFirmware(const char* board, const char* currentVersion,
                                  FirmwareInfo& out) {
  // board / version are simple tokens (esp32-wroom, gw-1.0.0) — no URL-escaping needed.
  std::string path = std::string("/firmware?board=") + board + "&version=" + currentVersion;
  String resp;
  int code = request("GET", path, "", resp);
  if (code != 200) {
    gw::Log.printf("[api] GET /firmware -> %d\n", code);
    return false;
  }
  JsonDocument rd;
  if (deserializeJson(rd, resp)) return false;
  out.update = rd["update"] | false;
  if (out.update) {
    out.version = rd["version"] | "";
    out.md5 = rd["md5"] | "";
    out.size = rd["size"].as<size_t>();
    // Only allow a single URL token and a complete catalog checksum. Update
    // silently skips its check if setMD5 rejects the supplied value.
    if (!rd["size"].is<size_t>() || out.size == 0 || out.version.empty() ||
        out.version.size() > 64 ||
        out.version.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-") != std::string::npos ||
        out.md5.size() != 32 || out.md5.find_first_not_of("0123456789abcdefABCDEF") != std::string::npos) {
      out.update = false;
      return false;
    }
  }
  return true;
}

bool GatewayClient::downloadAndFlash(const char* board, const FirmwareInfo& fw) {
  discardApiConnection();
  // Stream GET /firmware/binary straight into the idle OTA slot. We don't reuse
  // request() (it buffers the whole body into a std::string); a ~1MB image must be
  // written to flash as it arrives, so we drive HTTPClient's stream directly and
  // feed it to Update — while carrying the same auth headers every call sends. We
  // pass the exact version the check returned so the bytes match fw.md5 even if the
  // admin re-pins this gateway between the check and this download.
  std::string url =
      activeServer().base + "/firmware/binary?board=" + board + "&version=" + fw.version;
  VerifiedClient secure;
  HTTPClient http;
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  if (!http.begin(secure, url.c_str())) {
    gw::Log.println("[ota] http begin failed");
    return false;
  }
  http.addHeader("Authorization", String("Bearer ") + apiKey().c_str());
  http.addHeader("X-Gateway-Id", g_gatewayId.c_str());
  http.setTimeout(20000);  // a slow WiFi uplink still needs room to pull ~1MB

  int code = http.GET();
  if (code != 200) {
    gw::Log.printf("[ota] GET /firmware/binary -> %d\n", code);
    http.end();
    return false;
  }
  const int len = http.getSize();
  // /firmware/binary supplies Content-Length. Refuse missing, chunked or
  // inconsistent responses before touching the inactive partition.
  if (len <= 0 || static_cast<size_t>(len) != fw.size) {
    gw::Log.println("[ota] invalid image length");
    http.end();
    return false;
  }
  gw::Log.printf("[ota] downloading %d bytes (v%s)...\n", len, fw.version.c_str());

  if (!Update.begin((size_t)len)) {
    gw::Log.printf("[ota] Update.begin failed: %s\n", Update.errorString());
    http.end();
    return false;
  }
  // Catalog checksum for transfer corruption. HTTPS authenticates the source.
  if (!Update.setMD5(fw.md5.c_str())) {
    Update.abort();
    http.end();
    return false;
  }
  // Feed the task watchdog per chunk: a ~1.9MB pull over a poor uplink can outlast
  // its timeout, and that is slow, not hung.
  Update.onProgress([](size_t, size_t) { esp_task_wdt_reset(); });

  size_t written = Update.writeStream(*http.getStreamPtr());
  http.end();
  if (written != (size_t)len) {
    gw::Log.printf("[ota] wrote %u/%d bytes — aborting\n", (unsigned)written, len);
    Update.abort();
    return false;
  }
  if (!Update.end()) {  // require a complete, checksum-matched image
    gw::Log.printf("[ota] Update.end failed: %s\n", Update.errorString());
    return false;
  }
  // Remember what we're about to boot: if the next boot is NOT this version, it
  // was rolled back (ota_guard.h). The caller reboots.
  otaNotePending(fw.version);
  gw::Log.printf("[ota] flashed v%s OK — rebooting into the new image\n", fw.version.c_str());
  return true;
}

}  // namespace gw
