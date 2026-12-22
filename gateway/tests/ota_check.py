"""Exercise the production OTA methods with a fake HTTP stream and flash device."""
from pathlib import Path
import subprocess
import tempfile

gateway = Path(__file__).resolve().parents[1]
source = (gateway / 'src/gateway_client.cpp').read_text()
methods = source[source.index('bool GatewayClient::checkFirmware'):]
stub = r'''
#include <ArduinoJson.h>
#include <cassert>
#include "gateway_client.h"
#include "server_profile.h"
using String = std::string;
namespace gw {
struct {
  void println(const char*) {}
  template<class... T> void printf(const char*, T...) {}
} Log;
std::string manifest, pending, g_gatewayId;
int length = 128, result = 200;
bool refused, aborted, mismatch;
size_t written = 128, began;
void discardApiConnection() {}
void esp_task_wdt_reset() {}
void otaNotePending(std::string v) { pending = v; }
const std::string& apiKey() { return g_gatewayId; }
int request(const char*, const String&, const String&, String& body) {
  body = manifest;
  return 200;
}
const ServerProfile& activeServer() {
  static ServerProfile server{"https://test.invalid/api","test-key",{}};
  return server;
}
struct VerifiedClient {};
enum { HTTPC_DISABLE_FOLLOW_REDIRECTS };
struct HTTPClient {
  void setFollowRedirects(int mode) { assert(mode == HTTPC_DISABLE_FOLLOW_REDIRECTS); }
  bool begin(VerifiedClient&, const char* url) {
    assert(String(url) == "https://test.invalid/api/firmware/binary?board=board&version=gw-1.0.1");
    return true;
  }
  void addHeader(const char*, String) {}
  void setTimeout(int) {}
  int GET() { return result; }
  int getSize() { return length; }
  void end() {}
  int* getStreamPtr() { return &length; }
};
struct {
  bool begin(size_t len) { began = len; return true; }
  bool setMD5(const char*) { return !refused; }
  void onProgress(void (*)(size_t, size_t)) {}
  void abort() { aborted = true; }
  const char* errorString() { return ""; }
  size_t writeStream(int&) { return written; }
  bool end() { return !mismatch; }
} Update;
'''
check = r'''
int main() {
  using namespace gw;
  GatewayClient client;
  FirmwareInfo fw;
  auto check = [&]{ return client.checkFirmware("board", "old", fw); };
  auto flash = [&]{ return client.downloadAndFlash("board", fw); };
  JsonDocument doc;
  doc["update"] = true;
  doc["version"] = "gw-1.0.1";
  doc["size"] = 128;
  auto encode = [&]{ manifest.clear(); serializeJson(doc, manifest); };
  for (const auto& digest : {"", "abcd", "0123456789abcdef0123456789abcdeg"}) {
    doc["md5"] = digest;
    encode();
    assert(!check() && !fw.update);
  }
  doc["md5"] = "0123456789abcdef0123456789abcdef";
  for (auto v : {"", "v&board=other", "a/b"}) {
    doc["version"] = v;
    encode();
    assert(!check() && !fw.update);
  }
  doc["version"] = "gw-1.0.1";
  for (int n : {0, -1}) {
    doc["size"] = n;
    encode();
    assert(!check() && !fw.update);
  }
  doc["size"] = 128;
  encode();
  assert(check() && fw.update);
  result = 302;
  assert(!flash() && !began);
  result = 200;
  for (int n : {-1, 0, 127, 129}) {
    length = n;
    assert(!flash() && !began);
  }
  length = 128;
  refused = true;
  assert(!flash() && aborted && pending.empty());
  refused = aborted = false;
  written = 127;
  assert(!flash() && aborted && pending.empty());
  written = 128;
  mismatch = true;
  assert(!flash() && pending.empty());
  mismatch = false;
  assert(flash() && pending == "gw-1.0.1" && began == 128);
  puts("OTA manifest, redirect, length, checksum, abort and complete image checks passed");
}
'''
with tempfile.TemporaryDirectory() as tmp:
    cpp = Path(tmp) / 'check.cpp'
    cpp.write_text(stub + methods + check)
    binary = str(cpp.with_suffix(''))
    subprocess.run(['c++', '-std=c++17', '-fsanitize=undefined',
                    '-I' + str(gateway / 'src'),
                    '-I' + str(gateway / '.pio/libdeps/esp32-wroom/ArduinoJson/src'),
                    str(cpp), '-o', binary], check=True)
    subprocess.run([binary], check=True, timeout=10)
