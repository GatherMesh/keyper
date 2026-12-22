#include "mqtt_wake.h"

#include <Arduino.h>
#include <algorithm>
#include <atomic>
#include <cstring>
#include <esp_crt_bundle.h>
#include <mqtt_client.h>
#include <freertos/event_groups.h>

#include "gateway_client.h"
#include "mesh.h"
#include "server_profile.h"
#include "gwlog.h"

namespace gw {
namespace {
// ESP-MQTT runs on another task. Never run BLE, HTTPS or log uploads in callbacks.
// The topic stays immutable until esp_mqtt_client_destroy has joined that task.
std::atomic<bool> subscribed{false}, failed{false};
// A single bit coalesces bursts. Waiting never consumes it, so a notification
// between the last queue check and going to sleep can't be lost.
StaticEventGroup_t wakeStorage;
const auto wakeEvents = xEventGroupCreateStatic(&wakeStorage);
constexpr EventBits_t WAKE = 1;
esp_mqtt_client_handle_t client = nullptr;
std::string host, id, topic, brokerPassword;
uint16_t brokerPort = 443;
uint32_t started, retryAt, backoff = 2000;

void onEvent(void*, esp_event_base_t, int32_t eventId, void* data) {
  auto event = static_cast<esp_mqtt_event_handle_t>(data);
  switch (eventId) {
    case MQTT_EVENT_CONNECTED:
      if (esp_mqtt_client_subscribe(event->client, topic.c_str(), 1) < 0) failed = true;
      break;
    case MQTT_EVENT_SUBSCRIBED:
      if ((event->data && event->data_len && static_cast<uint8_t>(event->data[0]) >= 0x80) ||
          (event->error_handle && event->error_handle->error_type == MQTT_ERROR_TYPE_SUBSCRIBE_FAILED)) {
        failed = true;
        break;
      }
      subscribed = true;
      xEventGroupSetBits(wakeEvents, WAKE);  // Catch work committed during a disconnect.
      break;
    case MQTT_EVENT_DATA: {
      if (!event->topic || event->topic_len != (int)topic.size() ||
          memcmp(event->topic, topic.data(), topic.size()) || !event->data ||
          event->data_len != event->total_data_len || event->data_len < 4 ||
          event->data_len > 68) break;
      std::string_view payload(event->data, event->data_len);
      if (payload == "wake") signalWake();
      else if (payload.size() > 5 && payload.substr(0, 5) == "mesh:")
        mesh::queueWake(payload.substr(5));
      break;
    }
    case MQTT_EVENT_ERROR:
    case MQTT_EVENT_DISCONNECTED:
      subscribed = false;
      failed = true;
      break;
  }
}

void stop() {
  if (client) esp_mqtt_client_destroy(client);
  client = nullptr;
  subscribed = false;
  failed = false;
}

void retryLater() {
  stop();
  retryAt = millis() + backoff / 2 + esp_random() % (backoff / 2);
  if (backoff < 120000) backoff = std::min<uint32_t>(backoff * 2, 120000);
}

bool start() {
  static const char* alpn[] = {"mqtt", nullptr};
  const std::string username = gatewayId() + (standalone() ? "" : "?x-amz-customauthorizer-name=KeyperGateway");
  esp_mqtt_client_config_t cfg{};
  cfg.broker.address.hostname = host.c_str();
  cfg.broker.address.port = brokerPort;
  cfg.broker.address.transport = MQTT_TRANSPORT_OVER_SSL;
  if (activeServer().ca.empty()) cfg.broker.verification.crt_bundle_attach = esp_crt_bundle_attach;
  else cfg.broker.verification.certificate = activeServer().ca.c_str();
  if (brokerPassword.empty()) cfg.broker.verification.alpn_protos = alpn;
  cfg.credentials.client_id = id.c_str();
  cfg.credentials.username = brokerPassword.empty() ? username.c_str() : id.c_str();
  cfg.credentials.authentication.password = brokerPassword.empty() ? apiKey().c_str() : brokerPassword.c_str();
  cfg.session.keepalive = 30;
  cfg.network.disable_auto_reconnect = true; // main loop owns jitter and Wi-Fi recovery
  cfg.buffer.size = 1024;
  started = millis();
  client = esp_mqtt_client_init(&cfg);
  return client &&
         esp_mqtt_client_register_event(client, MQTT_EVENT_ANY, onEvent, nullptr) == ESP_OK &&
         esp_mqtt_client_start(client) == ESP_OK;
}
}  // namespace

void configureMqtt(const std::string& endpoint, const std::string& clientId,
                   uint16_t port, const std::string& password) {
  if (host == endpoint && id == clientId && port == brokerPort && password == brokerPassword) return;
  brokerPort = port;
  brokerPassword = password;
  stop();
  host = endpoint;
  id = clientId;
  topic = "keyper/v1/" + id + "/wake";
  backoff = 2000;
  retryAt = millis();
}

void serviceMqtt(bool networkReady) {
  if (host.empty() || id.empty()) return;
  if (!networkReady) {
    stop();
    retryAt = millis();
    return;
  }
  if (client) {
    if (failed || (!subscribed && millis() - started > 20000)) {
      Log.println("[mqtt] connection unavailable, using polling");
      retryLater();
    } else if (subscribed && millis() - started > 60000) {
      backoff = 2000;
    }
  } else if (int32_t(millis() - retryAt) >= 0 && !start()) {
    retryLater();
  }
}

void pauseMqtt() {
  if (!client) return;
  stop();
  retryAt = millis() + 120000 + esp_random() % 30000;
  Log.println("[mqtt] paused for HTTPS recovery, using polling");
}

bool mqttSubscribed() { return subscribed; }
void signalWake() { xEventGroupSetBits(wakeEvents, WAKE); }
bool wakePending() { return xEventGroupGetBits(wakeEvents) & WAKE; }
bool takeWake() { return xEventGroupClearBits(wakeEvents, WAKE) & WAKE; }
void waitForWake(uint32_t ms) {
  xEventGroupWaitBits(wakeEvents, WAKE, pdFALSE, pdFALSE, pdMS_TO_TICKS(ms));
}
}  // namespace gw
