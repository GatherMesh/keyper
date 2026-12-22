#include "server_profile.h"
#include <ArduinoJson.h>
#include <Preferences.h>
#include "config.h"
#include "provision.h"

namespace gw {
// Leave the legacy "apikey" in its original slot. Even an OTA rollback to
// pre-profile firmware can only send the Firebase key to the compiled base.
bool loadStandalone(ServerProfile& out) {
  Preferences prefs;
  if (!prefs.begin("keyper", true) || !prefs.isKey("server1")) return false;
  const auto len = prefs.getBytesLength("server1");
  if (!len || len > 4096) return false;
  std::string bytes(len, '\0');
  if (prefs.getBytes("server1", bytes.data(), len) != len) return false;
  JsonDocument doc;
  if (deserializeJson(doc, bytes)) return false;
  out = {doc["base"] | "", doc["key"] | "", doc["ca"] | ""};
  return validProfile(out);
}

static std::string& cachedBase() {
  static std::string base = [] {
    ServerProfile p;
    return loadStandalone(p) ? p.base : std::string{};
  }();
  return base;
}

bool saveStandalone(const ServerProfile& profile) {
  if (standalone() || !validProfile(profile) || profile.base == GATEWAY_API_BASE ||
      profile.key == activeServer().key) return false;
  JsonDocument doc;
  doc["base"] = profile.base;
  doc["key"] = profile.key;
  doc["ca"] = profile.ca;
  std::string bytes;
  serializeJson(doc, bytes);
  Preferences prefs;
  // A single NVS blob keeps a URL, trust anchor and credential inseparable.
  if (doc.overflowed() || bytes.empty() || bytes.size() > 4096 ||
      !prefs.begin("keyper", false) ||
      prefs.putBytes("server1", bytes.data(), bytes.size()) != bytes.size()) return false;
  cachedBase() = profile.base;
  return true;
}

bool standalone() {
  static const bool selected = [] {
    Preferences prefs;
    return prefs.begin("keyper", true) && prefs.getBool("useServer1", false);
  }();
  return selected;
}

const ServerProfile& activeServer() {
  // Immutable until reboot, including while MQTT owns pointers to the credential.
  static const ServerProfile active = [] {
    if (!standalone()) return ServerProfile{GATEWAY_API_BASE, provisionedApiKey(), ""};
    ServerProfile p;
    return loadStandalone(p) ? p : ServerProfile{};
  }();
  return active;
}

bool selectServer(bool useStandalone) {
  Preferences prefs;
  return prefs.begin("keyper", false) && prefs.putBool("useServer1", useStandalone) == 1;
}

const std::string& standaloneBase() { return cachedBase(); }
}  // namespace gw
