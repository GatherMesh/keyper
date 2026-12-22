"""Run the production profile/NVS and probe code with simulated HTTPS and flash."""
from pathlib import Path
import subprocess
import tempfile

gateway = Path(__file__).resolve().parents[1]
source = (gateway / "src/gateway_client.cpp").read_text()
probe = source[source.index("static bool probeServer"):source.index("static int request(")]
stub = r'''
#include <ArduinoJson.h>
#include <cassert>
#include <fstream>
#include <string>
#include "server_profile.h"
#define GATEWAY_API_BASE "https://firebase.example/api"
using String = std::string;
std::string folder;
bool storageOK = true;
struct Preferences {
  bool begin(const char* ns, bool) { assert(!strcmp(ns,"keyper")); return true; }
  bool isKey(const char* key) { return getBytesLength(key) > 0; }
  size_t getBytesLength(const char* key) {
    std::ifstream f(folder + key,std::ios::binary|std::ios::ate);
    return f ? size_t(f.tellg()) : 0;
  }
  size_t getBytes(const char* key, void* data, size_t len) {
    return std::ifstream(folder + key,std::ios::binary).read((char*)data,len).gcount();
  }
  size_t putBytes(const char* key,const void* data,size_t len) {
    if (!storageOK) return 0;
    std::ofstream(folder + key,std::ios::binary).write((const char*)data,len);
    return len;
  }
  bool getBool(const char* key,bool fallback) {
    bool b;
    return getBytes(key,&b,1) ? b : fallback;
  }
  size_t putBool(const char* key,bool b) { return putBytes(key,&b,1); }
};
namespace gw {
std::string provisionedApiKey() { return "firebase-key"; }
}
'''
fakes = r'''
namespace gw {
int restarts, handshakes, status = 200;
bool relayMode, acknowledged;
std::string g_gatewayId = "gw-abc", instruction;
std::string config = R"({"serverProfiles":1,"pollIntervalMs":15000})";
std::string jobs = R"({"profileProbe":true,"gatewayId":"gw-abc","jobs":[]})";
struct { void println(const char*) {} } Log;
struct { void restart() { ++restarts; } } ESP;
void delay(int) {}
void discardApiConnection() {}
void serviceMqtt(bool enabled) { assert(!enabled); }
void esp_task_wdt_reset() {}
bool otaPending() { return false; }
namespace mesh {
bool relay() { return relayMode; }
bool satellite() { return false; }
}
const std::string& apiKey() { return activeServer().key; }
int https(const char*,std::string path,std::string payload,String& response) {
  assert(path=="/server-profile" && !standalone());
  if (payload=="{}") response=instruction;
  else {
    JsonDocument doc;
    assert(!deserializeJson(doc,payload) && doc["id"]=="request");
    assert(doc.size()==2);
    acknowledged=doc["ok"].as<bool>();
  }
  return 200;
}
struct VerifiedClient {
  VerifiedClient(const ServerProfile& p) {
    assert(p.ca == (standalone() ? "" : "-----BEGIN CERTIFICATE-----test-----END CERTIFICATE-----"));
  }
};
enum { HTTPC_DISABLE_FOLLOW_REDIRECTS };
struct HTTPClient {
  bool posting = false;
  void setFollowRedirects(int m) { assert(m==HTTPC_DISABLE_FOLLOW_REDIRECTS); }
  bool begin(VerifiedClient&,std::string url) {
    ++handshakes;
    String base=standalone()?GATEWAY_API_BASE:"https://other.local:9443/api";
    assert(url==base+"/gateway-config" || url==base+"/jobs");
    return true;
  }
  void addHeader(std::string name,std::string v) {
    if(name=="Authorization") assert(v==(standalone()?"Bearer firebase-key":"Bearer other-key"));
    if(name=="X-Gateway-Id") assert(v==g_gatewayId);
  }
  int GET() { return status; }
  int POST(String body) {
    assert(body==R"({"profileProbe":true,"sightings":[]})");
    posting=true;
    return status;
  }
  int getSize() { return 100; }
  String getString() { return posting?jobs:config; }
};
'''
check = r'''
}
int main(int argc,char** argv) {
  using namespace gw;
  folder=std::string(argv[1])+"/";
  if (!strcmp(argv[2],"standalone")) {
    assert(standalone() && activeServer().base=="https://other.local:9443/api" && apiKey()=="other-key");
    status=401;
    processServerOp("switch_firebase");
    assert(!restarts);
    status=200;
    processServerOp("switch_firebase");
    assert(restarts==1);
    return 0;
  }
  assert(!standalone() && activeServer().base==GATEWAY_API_BASE && apiKey()=="firebase-key");
  if (!strcmp(argv[2],"returned")) {
    assert(standaloneBase()=="https://other.local:9443/api");
    return 0;
  }
  for(auto bad: {"http://host","https://","https://bad@host","https://host:0","https://host:99999",
      "https://host/../api","https://host/a?b","https://host/a#b","https://host\r\n"}) assert(!validBase(bad));
  assert(!probeServer({"https://other.local","firebase-key",""}));
  assert(!probeServer({"https://other.local","bad\nheader",""}));
  instruction=R"({"action":"test","id":"request","base":"https://other.local:9443/api","key":"other-key","ca":"-----BEGIN CERTIFICATE-----test-----END CERTIFICATE-----"})";
  auto test=[] { processServerOp("server_profile"); };
  relayMode=true; test(); relayMode=false;
  assert(handshakes==0);
  for(int error:{-1,301,401,500}) { status=error; test(); }
  status=200;
  auto good=config; config="{}"; test(); config=good;
  assert(handshakes==5);
  auto goodJobs=jobs;
  for(auto bad: {"<html>",R"({"jobs":[]})",R"({"profileProbe":true,"gatewayId":"other","jobs":[]})",
      R"({"profileProbe":true,"gatewayId":"gw-abc","jobs":[{}]})"}) { jobs=bad; test(); }
  jobs=goodJobs;
  storageOK=false; test();
  assert(!acknowledged && !restarts && standaloneBase().empty());
  storageOK=true; test();
  assert(acknowledged && !restarts && !standaloneBase().empty());
  instruction=R"({"action":"switch","id":"request","base":"https://other.local:9443/api"})";
  status=401; test(); assert(!acknowledged && !restarts);
  status=200; storageOK=false; test(); assert(!acknowledged && !restarts);
  storageOK=true; test(); assert(acknowledged && restarts==1);
}
'''
with tempfile.TemporaryDirectory() as tmp:
    folder = Path(tmp)
    for header in ["Preferences.h", "config.h", "provision.h"]:
        (folder / header).touch()
    cpp = folder / "test.cpp"
    cpp.write_text(stub + (gateway / "src/server_profile.cpp").read_text() + fakes + probe + check)
    binary = str(folder / "test")
    subprocess.run(["c++","-std=c++17","-fsanitize=undefined","-I"+tmp,"-I"+str(gateway/"src"),
                    "-I"+str(gateway/".pio/libdeps/esp32-wroom/ArduinoJson/src"),
                    str(cpp),"-o",binary],check=True)
    for mode in ["firebase","standalone","returned"]:
        subprocess.run([binary,tmp,mode],check=True,timeout=10)
print("Gateway profile checks passed including fresh processes for both reboots")
