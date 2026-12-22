"""Run the gateway's MQTT callback and reconnect loop with a fake clock and broker."""
from pathlib import Path
import subprocess
import tempfile

source = (Path(__file__).resolve().parents[1] / "src/mqtt_wake.cpp").read_text()
stubs = r'''
#include <atomic>
#include <cassert>
#include <cstring>
#include <string>
#include <string_view>
#include <algorithm>
#include <cstdint>
using esp_event_base_t = const char*;
using esp_mqtt_client_handle_t = void*;
struct Error { int error_type; };
struct Event {
  void* client{};
  const char* data{};
  const char* topic{};
  int data_len{}, total_data_len{}, topic_len{};
  Error* error_handle{};
};
using esp_mqtt_event_handle_t = Event*;
enum { ESP_OK, MQTT_EVENT_ANY, MQTT_EVENT_CONNECTED, MQTT_EVENT_SUBSCRIBED,
  MQTT_EVENT_DISCONNECTED, MQTT_EVENT_DATA, MQTT_EVENT_ERROR, MQTT_ERROR_TYPE_SUBSCRIBE_FAILED,
  MQTT_TRANSPORT_OVER_SSL };
static int starts, stops;
static uint32_t now;
using EventBits_t = uint32_t;
using StaticEventGroup_t = uint32_t;
constexpr bool pdFALSE = false;
uint32_t pdMS_TO_TICKS(uint32_t ms) { return ms; }
auto xEventGroupCreateStatic(StaticEventGroup_t* bits) { return bits; }
void xEventGroupSetBits(uint32_t* bits, uint32_t mask) { *bits |= mask; }
uint32_t xEventGroupGetBits(uint32_t* bits) { return *bits; }
uint32_t xEventGroupClearBits(uint32_t* bits, uint32_t mask) {
  auto prior = *bits; *bits &= ~mask; return prior;
}
void xEventGroupWaitBits(uint32_t* bits, uint32_t mask, bool clear, bool, uint32_t timeout) {
  assert(!clear);
  if (!(*bits & mask)) now += timeout;
}
uint32_t millis() { return now; }
uint32_t esp_random() { return 0; }
struct { void println(const char*) {} } Log;
void esp_crt_bundle_attach() {}
struct esp_mqtt_client_config_t {
  struct {
    struct { const char* hostname; int port, transport; } address;
    struct { void (*crt_bundle_attach)(); const char* certificate; const char** alpn_protos; } verification;
  } broker;
  struct {
    const char *client_id, *username;
    struct { const char* password; } authentication;
  } credentials;
  struct { int keepalive; } session;
  struct { bool disable_auto_reconnect; } network;
  struct { int size; } buffer;
};
bool alternate = false;
void* esp_mqtt_client_init(esp_mqtt_client_config_t* cfg) {
  if (cfg->broker.address.port == 8883) {
    assert(!cfg->broker.verification.alpn_protos);
    assert(!strcmp(cfg->credentials.username, "test"));
    assert(!strcmp(cfg->credentials.authentication.password, "broker-only"));
    return &starts;
  }
  assert(cfg->broker.address.port == 443);
  if (alternate) {
    assert(!cfg->broker.verification.crt_bundle_attach);
    assert(!strcmp(cfg->broker.verification.certificate, "private-ca"));
    assert(!strcmp(cfg->credentials.username, "gw-test"));
    assert(!strcmp(cfg->credentials.authentication.password, "other-key"));
    return &starts;
  }
  assert(cfg->broker.verification.crt_bundle_attach);
  assert(!strcmp(cfg->broker.verification.alpn_protos[0], "mqtt"));
  assert(!strcmp(cfg->credentials.authentication.password, "test-key"));
  assert(!strcmp(cfg->credentials.username, "gw-test?x-amz-customauthorizer-name=KeyperGateway"));
  return &starts;
}
int esp_mqtt_client_start(void*) { ++starts; return ESP_OK; }
void esp_mqtt_client_destroy(void*) { ++stops; }
int esp_mqtt_client_register_event(void*, int, void(*)(void*,const char*,int32_t,void*), void*) { return ESP_OK; }
int esp_mqtt_client_subscribe(void*,const char* topic,int qos) {
  assert(!strcmp(topic, "keyper/v1/test/wake") && qos == 1);
  return 1;
}
namespace gw {
void signalWake();
namespace mesh {
std::string forwarded;
void queueWake(std::string_view id) { forwarded = id; }
}
bool standalone() { return alternate; }
struct Profile { std::string ca; };
Profile& activeServer() { static Profile p; return p; }
std::string gatewayId() { return "gw-test"; }
const std::string& apiKey() { static const std::string key = "test-key", other = "other-key"; return alternate ? other : key; }
}
'''
check = r'''
int main() {
  using namespace gw;
  Event e;
  auto emit = [&](int event){ onEvent(nullptr, nullptr, event, &e); };
  serviceMqtt(true);
  assert(!starts && !mqttSubscribed());
  configureMqtt("host", "test", 443, "");
  serviceMqtt(true);
  emit(MQTT_EVENT_CONNECTED);
  assert(starts == 1 && !mqttSubscribed());
  emit(MQTT_EVENT_SUBSCRIBED);
  assert(mqttSubscribed() && takeWake() && !takeWake());
  e.data = "wake"; e.data_len = e.total_data_len = 4;
  e.topic = "keyper/v1/evil/wake"; e.topic_len = strlen(e.topic);
  emit(MQTT_EVENT_DATA);
  assert(!wakePending());
  e.topic = "keyper/v1/test/wake";
  emit(MQTT_EVENT_DATA); emit(MQTT_EVENT_DATA);
  waitForWake(1000);
  assert(now == 0 && wakePending());
  assert(takeWake() && !takeWake());
  e.data = "mesh:gw-leaf"; e.data_len = 7; e.total_data_len = 12;
  emit(MQTT_EVENT_DATA);
  assert(mesh::forwarded.empty());
  e.data_len = 12;
  emit(MQTT_EVENT_DATA);
  assert(mesh::forwarded == "gw-leaf" && !wakePending());
  waitForWake(1000);
  assert(now == 1000);
  now = 0;
  emit(MQTT_EVENT_DISCONNECTED);
  serviceMqtt(true);
  assert(!mqttSubscribed() && stops == 1);
  now = 999;
  serviceMqtt(true);
  assert(starts == 1);
  now = 1000;
  serviceMqtt(true);
  assert(starts == 2);
  e.data = "\x80"; e.data_len = 1;
  emit(MQTT_EVENT_SUBSCRIBED);
  serviceMqtt(true);
  assert(!mqttSubscribed() && stops == 2);
  serviceMqtt(false);
  serviceMqtt(true);
  assert(starts == 3);
  now += 20001;
  serviceMqtt(true);
  assert(stops == 3);
  configureMqtt("", "", 443, "");
  now += 200000;
  serviceMqtt(true);
  assert(starts == 3);
  alternate = true;
  activeServer().ca = "private-ca";
  configureMqtt("private","test",443,"");
  serviceMqtt(true);
  assert(starts == 4);
  configureMqtt("external","test",8883,"broker-only");
  serviceMqtt(true);
  assert(starts == 5);
  puts("MQTT: opt-in, TLS, subscription, coalescing, timeout, network recovery and fallback OK");
}
'''
with tempfile.TemporaryDirectory() as folder:
    cpp = Path(folder) / "check.cpp"
    cpp.write_text(stubs + source[source.index("namespace gw {"):] + check)
    binary = str(cpp.with_suffix(""))
    subprocess.run(["c++", "-std=c++17", "-fsanitize=undefined", str(cpp), "-o", binary], check=True)
    subprocess.run([binary], check=True, timeout=10)
