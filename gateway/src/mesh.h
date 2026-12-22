#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
#include <string_view>

namespace gw::mesh {
// The satellite never joins an AP. The relay serves one exchange at a time
// from the main loop, sharing its existing HTTPS client.
bool satellite();
bool relay();
void boot();
void leave();
void stopRadio();
void configure(JsonObjectConst config);
void queueWake(std::string_view id);
bool forwardPending();
void pollWake();
void service();
void telemetry(JsonObject gateway);
int request(const std::string& path, const std::string& body, String& out);
int forward(const char* id, const char* path, std::string_view body, String& out);
}  // namespace gw::mesh
