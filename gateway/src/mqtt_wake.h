#pragma once

#include <cstdint>
#include <string>

namespace gw {
// Called by the main loop only. Empty config (including older APIs) disables MQTT.
void configureMqtt(const std::string& endpoint, const std::string& clientId,
                   uint16_t port = 443, const std::string& password = {});
void serviceMqtt(bool networkReady);
// Yield the socket and TLS buffers when a primary HTTPS request is struggling.
void pauseMqtt();
bool mqttSubscribed();
void signalWake();
bool wakePending();
bool takeWake();
void waitForWake(uint32_t ms);
}  // namespace gw
