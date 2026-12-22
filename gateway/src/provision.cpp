#include "provision.h"

#include <ArduinoJson.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>
#include <esp_netif.h>

#include "gateway_client.h"
#include "gwlog.h"

namespace gw {

// Keep interface copy ASCII; UTF-8 still supports names and SSIDs in any language.
static const char PAGE_HEAD[] PROGMEM = R"html(<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Keyper gateway setup</title>
<style>
:root{color-scheme:light;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#24352f;background:#f3f5f1}
*{box-sizing:border-box}body{margin:0;padding:32px 20px 48px;line-height:1.5}
.shell{max-width:640px;margin:auto}.brand{display:flex;align-items:center;gap:12px;margin-bottom:32px;font-size:21px;font-weight:750;letter-spacing:-.6px}
.mark{display:grid;place-items:center;width:36px;height:36px;border-radius:10px;background:#245d48;color:#fff;font-size:22px}
.brand small{margin-left:auto;font-size:11px;font-weight:600;letter-spacing:1.4px;text-transform:uppercase;color:#596960}
.eyebrow{font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:#426451;margin:0 0 8px}
h1{font-size:clamp(27px,5vw,34px);letter-spacing:-1px;line-height:1.2;margin:0 0 12px}
.intro{color:#596960;margin:0 0 24px;max-width:52ch}.identity{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:12px;color:#596960;margin-bottom:24px}
code{font:12px ui-monospace,SFMono-Regular,Consolas,monospace;color:#24352f;overflow-wrap:anywhere}
.card{background:#fff;border:1px solid #dbe2da;border-radius:16px;box-shadow:0 6px 24px #24352f06;overflow:hidden}
.section{padding:24px 28px;border-bottom:1px solid #e8ece6}.section:last-child{border-bottom:0}
h2{display:flex;align-items:center;gap:10px;font-size:15px;margin:0 0 18px;letter-spacing:-.2px}
.step{display:grid;place-items:center;width:25px;height:25px;border-radius:50%;background:#edf3ed;color:#426451;font-size:11px}
label{display:block;font-size:13px;font-weight:650;margin:18px 0 7px}h2+label{margin-top:0}
.optional{font-weight:400;color:#596960}input{display:block;width:100%;min-height:46px;padding:11px 13px;border:1px solid #bcc9bf;border-radius:8px;background:#fff;color:#24352f;font:inherit;font-size:16px}
input::placeholder{color:#6c7970}input:focus-visible,button:focus-visible,a:focus-visible{outline:3px solid #b8d8c2;outline-offset:3px}input:focus{border-color:#245d48}
.hint{display:block;font-size:12px;line-height:1.6;color:#596960;margin:7px 0 0}
.actions{padding:22px 28px;background:#fafbf9}button{width:100%;min-height:48px;border:0;border-radius:8px;background:#245d48;color:#fff;font:inherit;font-size:14px;font-weight:650;cursor:pointer}button:hover{background:#194b38}button:active{background:#123a2b}
.actions p{text-align:center;margin:10px 0 0;font-size:12px;color:#596960}
footer{margin-top:20px;font-size:12px;color:#596960;text-align:center}.success{padding:28px}.success p{color:#596960;margin:0 0 20px}.success p:last-child{margin-bottom:0}
.status{display:inline-flex;align-items:center;gap:8px;padding:6px 10px;border-radius:6px;background:#edf3ed;color:#245d48;font-size:12px;font-weight:650;margin-bottom:20px}.status::before{content:"";width:7px;height:7px;background:#347450;border-radius:50%}
@media(max-width:480px){body{padding:24px 16px 32px}.brand{margin-bottom:26px}.section,.actions,.success{padding:20px}.brand small{font-size:10px;letter-spacing:1px}}
</style></head><body><div class="shell">
<header class="brand"><span class="mark" aria-hidden="true">k</span>keyper<small>Gateway setup</small></header>
<main>)html";

static const char PAGE[] PROGMEM = R"html(
<p class="eyebrow">Local configuration</p>
<h1>Connect your gateway.</h1>
<p class="intro">Give your gateway a name, connect it to WiFi and link it to your Keyper organisation.</p>
<div class="identity"><span>Gateway ID</span><code>%ID%</code></div>
<form class="card" method="post" action="/save" accept-charset="UTF-8">
<section class="section" aria-labelledby="device-heading">
<h2 id="device-heading"><span class="step" aria-hidden="true">1</span>Device details</h2>
<label for="name">Gateway name <span class="optional">(optional)</span></label>
<input id="name" name="name" value="%NAME%" maxlength="48" placeholder="e.g. Main entrance" aria-describedby="name-hint">
<small class="hint" id="name-hint">Choose a name that helps you recognise this gateway.</small>
</section>
<section class="section" aria-labelledby="wifi-heading">
<h2 id="wifi-heading"><span class="step" aria-hidden="true">2</span>WiFi connection</h2>
<label for="ssid">Network name (SSID)</label>
<input id="ssid" name="ssid" %SSID_REQ% maxlength="32" list="nets" placeholder="Select or enter a network" autocapitalize="none" spellcheck="false" aria-describedby="ssid-hint">
<datalist id="nets">%NETS%</datalist>
<small class="hint" id="ssid-hint">%SSID_HINT%</small>
<label for="pass">WiFi password</label>
<input id="pass" name="pass" type="password" maxlength="63" autocomplete="new-password" aria-describedby="pass-hint">
<small class="hint" id="pass-hint">Leave blank for an open network.</small>
</section>
<section class="section" aria-labelledby="key-heading">
<h2 id="key-heading"><span class="step" aria-hidden="true">3</span>Link to Keyper</h2>
<label for="apikey">API key</label>
<input id="apikey" name="apikey" type="password" maxlength="128" placeholder="kpr_..." autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="key-hint">
<small class="hint" id="key-hint">In the Keyper portal, open Settings &gt; API keys. Leave blank to keep the current key.</small>
</section>
<div class="actions"><button type="submit">Save and restart gateway</button>
<p>Your connection to this setup network will close during restart.</p></div>
</form></main><footer>Keyper gateway / Local setup</footer></div></body></html>)html";

static const char SAVED_PAGE[] PROGMEM = R"html(
<p class="eyebrow">Configuration saved</p><h1>Your gateway is restarting.</h1>
<p class="intro">Your settings have been saved on this device.</p>
<div class="card success"><div class="status">Settings saved</div>
<h2>What happens next</h2>
<p>The gateway will restart and try to connect using its saved WiFi settings. This setup network will disconnect.</p>
<p>Reconnect your phone or computer to your usual network, then open the Keyper portal to check the gateway's status.</p>
</div></main><footer>Keyper gateway / Local setup</footer></div></body></html>)html";

static void replaceAll(std::string& s, const char* from, const std::string& to) {
  for (size_t p = s.find(from); p != std::string::npos; p = s.find(from, p + to.size()))
    s.replace(p, strlen(from), to);
}

static std::string escape(const std::string& in) {
  std::string out;
  for (char c : in) {
    if (c == '&') out += "&amp;";
    else if (c == '<') out += "&lt;";
    else if (c == '"') out += "&quot;";
    else out += c;
  }
  return out;
}

static std::string readPref(const char* key) {
  Preferences p;
  p.begin("keyper", true);
  String s = p.getString(key, "");
  p.end();
  return s.c_str();
}
std::string provisionedName() { return readPref("name"); }
std::string provisionedApiKey() { return readPref("apikey"); }

// Prepend the new network to the persisted list (same shape as saveNetworksToNvs
// in main.cpp) so it's tried first on the next boot and survives a /wifi refresh.
static void saveNetwork(const std::string& ssid, const std::string& pass) {
  Preferences p;
  p.begin("keyper", false);
  JsonDocument doc;
  deserializeJson(doc, p.getString("wifi", "{}"));
  JsonDocument out;
  JsonArray arr = out["networks"].to<JsonArray>();
  JsonObject o = arr.add<JsonObject>();
  o["ssid"] = ssid;
  o["password"] = pass;
  o["mode"] = "all";
  o["bssids"].to<JsonArray>();
  for (JsonVariant n : doc["networks"].as<JsonArray>()) {
    if ((n["ssid"] | "") != ssid) arr.add(n);
  }
  std::string s;
  serializeJson(out, s);
  p.putString("wifi", s.c_str());
  p.end();
}

void runProvisioningPortal() {
  // Scan BEFORE starting the AP so the SSID datalist is populated (scanning in
  // AP+STA mode works but is flakier).
  WiFi.mode(WIFI_STA);
  std::string nets;
  int found = WiFi.scanNetworks();
  for (int i = 0; i < found; i++) nets += "<option value=\"" + escape(WiFi.SSID(i).c_str()) + "\">";
  WiFi.scanDelete();

  const bool hasNetworks = readPref("wifi").find("\"ssid\"") != std::string::npos;
  std::string ap = "keyper-" + gatewayId();
  WiFi.mode(WIFI_AP);
  WiFi.softAP(ap.c_str());
  delay(100);
  // Core 3.x: after the STA-mode scan above, the AP's DHCP server can come up dead
  // with the default config — stations associate but never get a lease. Setting the
  // AP addressing explicitly restarts dhcps and pins the well-known 192.168.4.1.
  WiFi.softAPConfig(IPAddress(192, 168, 4, 1), IPAddress(192, 168, 4, 1),
                    IPAddress(255, 255, 255, 0));
  // Stations were associating but never getting a lease — check the DHCP server
  // directly and force-start it if the core left it stopped.
  esp_netif_t* apif = esp_netif_get_handle_from_ifkey("WIFI_AP_DEF");
  esp_netif_dhcp_status_t dhcps = ESP_NETIF_DHCP_INIT;
  if (apif) esp_netif_dhcps_get_status(apif, &dhcps);
  Log.printf("[provision] AP ip %s, dhcps status %d\n", WiFi.softAPIP().toString().c_str(), (int)dhcps);
  if (apif && dhcps != ESP_NETIF_DHCP_STARTED) {
    esp_err_t e = esp_netif_dhcps_start(apif);
    Log.printf("[provision] dhcps force-start -> %d\n", (int)e);
  }
  Log.printf("[provision] hosting open AP \"%s\" — browse to http://%s/\n", ap.c_str(),
             WiFi.softAPIP().toString().c_str());
  // Trace how far a client gets (associate → DHCP → HTTP) — the serial log is the
  // only view into a portal that "does nothing" from the phone's side.
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t) { Log.println("[provision] station joined"); },
               ARDUINO_EVENT_WIFI_AP_STACONNECTED);
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t) { Log.println("[provision] station left"); },
               ARDUINO_EVENT_WIFI_AP_STADISCONNECTED);
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t info) {
    Log.printf("[provision] station got IP " IPSTR "\n", IP2STR(&info.wifi_ap_staipassigned.ip));
  }, ARDUINO_EVENT_WIFI_AP_STAIPASSIGNED);

  DNSServer dns;
  dns.start(53, "*", WiFi.softAPIP());  // captive portal: every hostname → us
  WebServer http(80);
  bool done = false;

  http.onNotFound([&] {  // includes the OS captive-portal probes
    Log.println("[provision] http redirect");
    http.sendHeader("Location", "http://" + WiFi.softAPIP().toString() + "/", true);
    http.send(302, "text/plain", "");
  });
  http.on("/", HTTP_GET, [&] {
    Log.println("[provision] http / -> setup page");
    std::string page = PAGE_HEAD;
    page += PAGE;
    replaceAll(page, "%ID%", escape(gatewayId()));
    replaceAll(page, "%NAME%", escape(provisionedName()));
    replaceAll(page, "%NETS%", nets);
    // Re-provisioning (a dropped API key) keeps the stored WiFi — SSID optional.
    replaceAll(page, "%SSID_REQ%", hasNetworks ? "" : "required");
    replaceAll(page, "%SSID_HINT%", hasNetworks
        ? "Leave blank to keep your saved WiFi. Enter a network and password to change it."
        : "Choose a nearby network or type its name. A network is required for first-time setup.");
    http.sendHeader("Cache-Control", "no-store");
    http.send(200, "text/html; charset=utf-8", page.c_str());
  });
  http.on("/save", HTTP_POST, [&] {
    std::string ssid = http.arg("ssid").c_str(), pass = http.arg("pass").c_str();
    std::string name = http.arg("name").c_str(), key = http.arg("apikey").c_str();
    if (ssid.empty() && !hasNetworks) {
      http.send(400, "text/plain", "SSID required");
      return;
    }
    if (!ssid.empty()) saveNetwork(ssid, pass);
    Preferences p;
    p.begin("keyper", false);
    p.putString("name", name.c_str());
    if (!key.empty()) p.putString("apikey", key.c_str());
    p.end();
    std::string page = PAGE_HEAD;
    page += SAVED_PAGE;
    http.send(200, "text/html; charset=utf-8", page.c_str());
    Log.printf("[provision] saved ssid=\"%s\" name=\"%s\" key=%s — rebooting\n", ssid.c_str(), name.c_str(),
               key.empty() ? "kept" : "new");
    done = true;
  });
  http.begin();

  // ponytail: blocks forever with no timeout — the gateway is useless without
  // an uplink anyway. Add a retry-STA timer if a flapping AP turns out to strand
  // devices in portal mode.
  while (!done) {
    dns.processNextRequest();
    http.handleClient();
    delay(2);
  }
  delay(500);
  ESP.restart();
}

}  // namespace gw
