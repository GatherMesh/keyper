#pragma once
#include <string>

namespace gw {

// Captive-portal provisioning: host an open AP ("keyper-gw-xxxx") with a one-page
// form to set a WiFi SSID/password and the gateway's display name. Blocks until
// the form is submitted, then reboots. Both values land in NVS ("keyper" ns):
//   wifi  — the same JSON list saveNetworksToNvs() writes (the new SSID prepended)
//   name  — the display name, sent in telemetry (see provisionedName())
//   apikey — control-plane bearer key (the only source; nothing is baked in)
void runProvisioningPortal();

// Name set via the portal ("" if none).
std::string provisionedName();

// API key set via the portal ("" if none — boot reopens the portal).
std::string provisionedApiKey();

}  // namespace gw
