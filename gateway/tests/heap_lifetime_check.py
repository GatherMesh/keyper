"""Run real log-buffer and job-lifetime code with small host hardware stubs.
Run: python3 gateway/tests/heap_lifetime_check.py
"""
from pathlib import Path
import subprocess
import tempfile

gateway = Path(__file__).resolve().parents[1]
main = (gateway / 'src/main.cpp').read_text()
coex = main[main.index('struct CoexBtScope'):main.index('static gw::GatewayClient g_api')]
jobs = main[main.index('static std::vector<gw::OpReport> executeJob'):main.index('// ── lifecycle')]
log = (gateway / 'src/gwlog.cpp').read_text().split('// ── ESP-IDF log capture')[0]
log = log.replace('#include <esp_log.h>', '') + '\n}\n'
stubs = r'''
#pragma once
#include <cstddef>
#include <cstdint>
#include <cstdio>
using SemaphoreHandle_t = void*;
constexpr int portMAX_DELAY = 0;
inline void* xSemaphoreCreateMutex() { return reinterpret_cast<void*>(1); }
inline void xSemaphoreTake(void*, int) {}
inline void xSemaphoreGive(void*) {}
inline unsigned long millis() { return 1000; }
inline void delay(int) {}
struct Print {
  virtual size_t write(uint8_t) = 0;
  virtual size_t write(const uint8_t*, size_t) = 0;
  template<class... T> void printf(const char*, T...) {}
  void println(const char*) {}
};
struct { void begin(unsigned long) {} void write(const uint8_t*, size_t) {} } Serial;
'''
check = r'''
#include <cassert>
#include "gateway_client.h"
static int live = 0, attempts = 0, failures = 0, executed = 0;
static bool connected = false, failReconnect = false, dropLink = false;
struct Credentials { std::vector<uint8_t> aesKey; int version; };
using LockVersion = int;
using LockCred = int;
std::vector<uint8_t> defaultAesKey() { return {}; }
Credentials makeCredsFromJob(const gw::JobCreds&) { return {}; }
Credentials makeCreds(const LockCred&) { return {}; }
const LockCred* findCreds(const std::string&) { return nullptr; }
std::string normMac(const std::string& s) { return s; }
void esp_task_wdt_reset() {}
#define CONFIG_IDF_TARGET_ESP32C6 1
enum wifi_ps_type_t { WIFI_PS_NONE, WIFI_PS_MIN_MODEM, WIFI_PS_MAX_MODEM };
enum { ESP_OK, ESP_COEX_PREFER_BT, ESP_COEX_PREFER_BALANCE };
static int priority = ESP_COEX_PREFER_BALANCE;
static wifi_ps_type_t power = WIFI_PS_NONE;
void esp_coex_preference_set(int mode) { priority = mode; }
int esp_wifi_get_ps(wifi_ps_type_t* mode) { *mode = power; return ESP_OK; }
int esp_wifi_set_ps(wifi_ps_type_t mode) { power = mode; return ESP_OK; }
''' + coex + r'''
struct NimBleTransport {
  explicit NimBleTransport(const std::string&) {
    assert(priority == ESP_COEX_PREFER_BT && power == WIFI_PS_MIN_MODEM);
    ++live;
  }
  ~NimBleTransport() { assert(!connected); --live; }
  void useKnownAddress(const std::string&, uint8_t) {}
  bool isConnected() { return connected; }
};
struct TTLock {
  TTLock(NimBleTransport&, const Credentials&) { ++live; }
  ~TTLock() { --live; }
  bool connect() { connected = ++attempts > failures && !(failReconnect && executed); return connected; }
  void disconnect() { connected = false; }
};
gw::OpReport execOp(TTLock&, const gw::OpItem& op, const std::string&, int) {
  ++executed;
  if (dropLink) connected = false;
  gw::OpReport result;
  result.opId = op.opId;
  result.ok = true;
  return result;
}
static std::vector<gw::OpReport> reported;
static bool wasUnreachable;
void deliverReport(const std::string&, std::vector<gw::OpReport> results, bool unreachable = false) {
  assert(live == 0 && !connected); // All BLE state and priority released BEFORE HTTP.
  assert(priority == ESP_COEX_PREFER_BALANCE && power == WIFI_PS_NONE);
  reported = std::move(results);
  wasUnreachable = unreachable;
}
'''
check += jobs + r'''
int main() {
  gw::Log.begin(115200);
  power = WIFI_PS_MAX_MODEM;
  { CoexBtScope session; assert(power == WIFI_PS_MAX_MODEM); }
  assert(power == WIFI_PS_MAX_MODEM);
  power = WIFI_PS_NONE;
  // Overflow retains the newest 64 lines; take/putBack preserves order and ownership.
  for (int i = 0; i < 100; ++i) {
    auto line = std::to_string(i) + ":" + std::string(180, 'x') + "\n";
    gw::Log.capture(line.data(), line.size());
  }
  auto first = gw::Log.take(20);
  assert(first.size() == 20 && first.front().find("36:") != std::string::npos);
  assert(first.back().find("55:") != std::string::npos);
  gw::Log.capture("new\n", 4);
  gw::Log.putBack(std::move(first));
  auto all = gw::Log.take();
  assert(all.size() == 64 && all.front().find("37:") != std::string::npos);
  assert(all.back().find("new") != std::string::npos && gw::Log.empty());
  for (const auto& line : all) assert(line.size() <= 195);
  gw::Log.capture("partial", 7);
  assert(gw::Log.take().size() == 1 && gw::Log.empty());
  gw::Job job;
  job.mac = "test";
  job.ops.resize(2);
  job.ops[0].opId = "one"; job.ops[1].opId = "two";
  runJob(job, {}); // no credentials
  assert(reported.size() == 2 && !wasUnreachable && attempts == 0);
  job.creds.present = true;
  failures = 3;
  runJob(job, {}); // every connect failed
  assert(reported.size() == 2 && wasUnreachable && executed == 0);
  failures = 0;
  runJob(job, {}); // successful batch
  assert(reported.size() == 2 && reported[1].ok && !wasUnreachable);
  executed = 0; dropLink = true; failReconnect = true;
  runJob(job, {}); // reconnect failure: only attempted operations are reported
  assert(reported.size() == 1 && reported[0].opId == "one" && !wasUnreachable);
  puts("heap lifetime: bounded logs, retry order, BLE cleanup on all report paths OK");
}
'''
with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    (tmp / 'Arduino.h').write_text(stubs)
    (tmp / 'check.cpp').write_text(log + check)
    binary = str(tmp / 'check')
    subprocess.run(['c++', '-std=c++17', '-fsanitize=undefined', '-g',
                    '-I' + str(tmp), '-I' + str(gateway / 'src'),
                    str(tmp / 'check.cpp'), '-o', binary], check=True)
    subprocess.run([binary], check=True, timeout=20)
