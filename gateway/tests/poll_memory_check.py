"""Exercise the real poll decoder on the host (uses installed ArduinoJson).

Run: python3 gateway/tests/poll_memory_check.py
The hardware HTTP/WiFi calls are replaced; the production decoder is extracted
unchanged so buffer lifetime and vector moves are exercised.
"""
from pathlib import Path
import subprocess
import tempfile

gateway = Path(__file__).resolve().parents[1]
source = (gateway / "src/gateway_client.cpp").read_text()
helpers = source[source.index("static long long epochSeconds"):source.index("// ── Endpoints")]
poll = source[source.index("bool GatewayClient::pollJobs"):source.index("bool GatewayClient::reportJob")]
test = r'''
#include <ArduinoJson.h>
#include <cassert>
#include <cstdio>
#include "gateway_client.h"
using String = std::string;
#define FW_VERSION "test"
#define LOCK_TZ_OFFSET_MINUTES 600
#define FW_BOARD "esp32-wroom"
struct {
  int RSSI() { return -50; }
  String SSID() { return "test"; }
  String BSSIDstr() { return "02:11:22:33:44:55"; }
  String macAddress() { return "00:00:00:00:00:00"; }
  auto& localIP() { return *this; }
  String toString() { return "127.0.0.1"; }
} WiFi;
struct {
  unsigned getFreeHeap() { return 100000; }
  unsigned getMinFreeHeap() { return 10000; }
  unsigned getMaxAllocHeap() { return 40000; }
} ESP;
int esp_reset_reason() { return 4; }
namespace gw {
namespace mesh { void telemetry(JsonObject) {} }
struct {
  void println(const char*) {}
  template<class... T> void printf(const char*, T...) {}
} Log;
String staticIpActive;
bool standalone() { return false; }
String standaloneBase() { return "https://test.invalid"; }
String uptimeStr() { return "test"; }
String provisionedName() { return "test"; }
String otaFailedVersion() { return ""; }
void otaClearFailed() {}
String response;
int request(const char*, const String&, const String& body, String& out) {
  JsonDocument sent;
  assert(!deserializeJson(sent, body));
  assert(sent["gateway"]["heapMin"] == 10000);
  assert(sent["gateway"]["bssid"] == "02:11:22:33:44:55");
  assert(sent["gateway"]["mac"] == "00:00:00:00:00:00");
  assert(sent["gateway"]["serverProfile"] == "firebase");
  assert(sent["gateway"]["standaloneBase"] == "https://test.invalid");
  if (sent["wake"] == true) {
    assert(sent["sightings"].size() == 0 && sent["gateway"]["mqttConnected"] == true);
  } else {
    assert(sent["sightings"].size() == 1 && sent["gateway"]["mqttConnected"] == false);
  }
  out = response;
  return 200;
}
'''
test += helpers + poll + r'''
}
int main() {
  // The old five-lock response, with long IDs, schedules and 32-bit card UIDs.
  JsonDocument payload;
  payload["gatewayOps"].add("check_config");
  for (int j = 0; j < 5; ++j) {
    auto job = payload["jobs"].add<JsonObject>();
    job["lockId"] = "lock-" + std::to_string(j);
    job["mac"] = "00:11:22:33:44:55";
    if (j < 4) job["utcOffsetMinutes"] = j == 0 ? 0 : j == 1 ? -300 : j == 2 ? 660 : 345;
    job["creds"]["aesKeyHex"] = "0123456789abcdef0123456789abcdef";
    job["creds"]["adminPs"] = 4294967295u;
    job["creds"]["unlockKey"] = 1;
    for (int i = 0; i < 10; ++i) {
      auto op = job["ops"].add<JsonObject>();
      op["opId"] = std::string(60, 'x') + std::to_string(i);
      op["action"] = "ensure_card";
      op["payload"]["value"] = 4294967295ULL;
      op["payload"]["validToOffsetMinutes"] = 660;
      op["payload"]["validTo"]["_seconds"] = 1800000000;
      op["payload"]["cycle"]["days"].add(2);
    }
  }
  serializeJson(payload, gw::response);
  payload.clear();
  std::vector<gw::Job> jobs;
  std::vector<std::string> ops;
  assert(gw::GatewayClient().pollJobs({{"lock", -60, "lock"}}, jobs, ops));
  gw::response.clear();  // decoded jobs must own every string after buffers die
  assert(jobs.size() == 5 && ops.at(0) == "check_config");
  for (int j = 0; j < 5; ++j) {
    assert(jobs[j].lockId == "lock-" + std::to_string(j));
    assert(jobs[j].ops.size() == 10 && jobs[j].creds.present);
    assert(jobs[j].creds.adminPs == 4294967295u && jobs[j].creds.unlockKey == 1);
    const int offsets[] = {0, -300, 660, 345, 600};
    assert(jobs[j].utcOffsetMinutes == offsets[j]);
    for (const auto& op : jobs[j].ops) {
      assert(op.value == "4294967295" && op.opId.size() == 61);
      assert(op.validFromOffsetMinutes == offsets[j] && op.validToOffsetMinutes == 660);
      assert(op.validTo == 1800000000 && op.cycleDays.at(0) == 2);
    }
  }
  jobs.clear(); ops.clear();
  gw::response = "{\"jobs\":[],\"gatewayOps\":[]}";
  assert(gw::GatewayClient().pollJobs({{"lock", -60, "lock"}}, jobs, ops));
  assert(jobs.empty() && ops.empty());
  assert(gw::GatewayClient().pollJobs({}, jobs, ops, true, true));
  for (const char* invalid : {"{broken", "{}", R"({"jobs":{}})", R"({"jobs":[{}]})",
       R"({"jobs":[],"gatewayOps":"reboot"})",
       R"({"jobs":[{"lockId":"id","mac":"m","creds":{"aesKeyHex":"bad"},"ops":[{"opId":"o","action":"read_battery"}]}]})"}) {
    gw::response = invalid;
    assert(!gw::GatewayClient().pollJobs({{"lock", -60, "lock"}}, jobs, ops));
  }
  puts("poll decoder: 50 operations, owned buffers, empty and malformed replies OK");
}
'''
with tempfile.TemporaryDirectory() as tmp:
    cpp = Path(tmp) / "check.cpp"
    cpp.write_text(test)
    binary = str(Path(tmp) / "check")
    subprocess.run(["c++", "-std=c++17", "-fsanitize=undefined", "-g",
                    "-I" + str(gateway / "src"),
                    "-I" + str(gateway / ".pio/libdeps/esp32-wroom/ArduinoJson/src"),
                    str(cpp), "-o", binary], check=True)
    subprocess.run([binary], check=True, timeout=20)
