#include <Wire.h>
#include <Adafruit_PN532.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLE2902.h>
#include <BLEHIDDevice.h>
#include <BLESecurity.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ESPmDNS.h>
#include <WebSocketsServer.h>
#include <Preferences.h>
#include "config.h"  // FW_VERSION

// PN532 over I2C: SDA 18, SCL 20 (XIAO ESP32C6 D10/D9)
Adafruit_PN532 nfc(-1, -1, &Wire);  // IRQ/RESET unused in I2C polling mode
Preferences prefs;
WebSocketsServer ws(81);

#define SERVICE_UUID   "9a8f0001-72d6-4f4c-9c8e-2a1b3c4d5e6f"
#define CARD_CHAR_UUID "9a8f0002-72d6-4f4c-9c8e-2a1b3c4d5e6f"
#define SSID_CHAR_UUID "9a8f0003-72d6-4f4c-9c8e-2a1b3c4d5e6f"
#define PASS_CHAR_UUID "9a8f0004-72d6-4f4c-9c8e-2a1b3c4d5e6f"
#define NAME_CHAR_UUID "9a8f0005-72d6-4f4c-9c8e-2a1b3c4d5e6f"
#define URL_CHAR_UUID  "9a8f0006-72d6-4f4c-9c8e-2a1b3c4d5e6f"
#define MODE_CHAR_UUID "9a8f0007-72d6-4f4c-9c8e-2a1b3c4d5e6f"

BLECharacteristic *cardChar, *kbdInput;
String devName, wifiSsid, wifiPass, hookUrl;
String mode;  // keyboard (default) | wifi | ble
bool wifiUp = false;
uint32_t rebootAt = 0;  // config changes apply via reboot, ~2s after last write

void saveConfig(const char *key, const String &val) {
  prefs.putString(key, val);
  rebootAt = millis() + 2000;  // pushed out by each write so ssid+pass land together
}

class ConfigWrite : public BLECharacteristicCallbacks {
  const char *key;
public:
  ConfigWrite(const char *k) : key(k) {}
  void onWrite(BLECharacteristic *c) override {
    saveConfig(key, String(c->getValue().c_str()));
    Serial.printf("OK %s (BLE write, rebooting to apply)\n", key);
  }
};

class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *) override { Serial.println("# BLE client connected"); }
  void onDisconnect(BLEServer *s) override { s->getAdvertising()->start(); }
};

// mDNS hostname: lowercase, non-alnum -> '-'
String hostnameFromName(const String &n) {
  String h;
  for (char c : n) h += isalnum(c) ? (char)tolower(c) : '-';
  return h;
}

// BLE HID keyboard: one 8-byte input report (modifiers, reserved, 6 keys), no LED output report
static const uint8_t KBD_REPORT_MAP[] = {
  0x05, 0x01, 0x09, 0x06, 0xA1, 0x01, 0x85, 0x01,              // Usage Page/Usage Keyboard, Collection, Report ID 1
  0x05, 0x07, 0x19, 0xE0, 0x29, 0xE7, 0x15, 0x00, 0x25, 0x01,  // modifier bits
  0x75, 0x01, 0x95, 0x08, 0x81, 0x02,
  0x75, 0x08, 0x95, 0x01, 0x81, 0x01,                          // reserved byte
  0x75, 0x08, 0x95, 0x06, 0x15, 0x00, 0x25, 0x65,              // 6 key codes
  0x05, 0x07, 0x19, 0x00, 0x29, 0x65, 0x81, 0x00,
  0xC0
};

// diagnostics: did the host bond, and does it accept key reports?
static int kbdStatus = -1, kbdFails = 0;
class KbdStatus : public BLECharacteristicCallbacks {
  void onStatus(BLECharacteristic *, Status s, uint32_t) override { kbdStatus = (int)s; if (s != SUCCESS_NOTIFY) kbdFails++; }
};
class SecurityLog : public BLESecurityCallbacks {
  bool onSecurityRequest() override { return true; }
  bool onConfirmPIN(uint32_t) override { return true; }
  uint32_t onPassKeyRequest() override { return 0; }
  void onPassKeyNotify(uint32_t) override {}
  // once bonded, ask for the fastest interval Apple allows HID devices: 11.25-30ms, 3s timeout
#if CONFIG_BLUEDROID_ENABLED
  void onAuthenticationComplete(esp_ble_auth_cmpl_t a) override {
    Serial.printf("# BLE pairing %s\n", a.success ? "ok" : "FAILED");
    if (a.success) BLEDevice::getServer()->updateConnParams(a.bd_addr, 9, 24, 0, 300);
  }
#else
  void onAuthenticationComplete(ble_gap_conn_desc *d) override {
    Serial.printf("# BLE pairing %s\n", d->sec_state.encrypted ? "ok (encrypted)" : "FAILED");
    if (d->sec_state.encrypted) BLEDevice::getServer()->updateConnParams(d->conn_handle, 9, 24, 0, 300);
  }
#endif
};

// HID keycode for one UID char (0-9 A-F ':' '\n'); false for anything else
bool keyFor(char c, uint8_t &mod, uint8_t &key) {
  mod = 0;
  if (c >= '1' && c <= '9') key = 0x1E + c - '1';
  else if (c == '0') key = 0x27;
  else if (c >= 'A' && c <= 'F') { key = 0x04 + c - 'A'; mod = 0x02; }  // shift: uppercase
  else if (c == ':') { key = 0x33; mod = 0x02; }                          // shift+;
  else if (c == '\n') key = 0x28;
  else return false;
  return true;
}

void sendReport(uint8_t mod, uint8_t key) {
  uint8_t report[8] = {mod, 0, key};
  kbdInput->setValue(report, 8); kbdInput->notify(); delay(8);  // pacing so the BLE stack never runs out of buffers
}

// a report holding a new key releases the old one, so only a repeated char needs an explicit release
void typeLine(const char *s) {
  kbdFails = 0;
  int n = 0;
  uint8_t mod, key, prev = 0;
  String line = String(s) + '\n';
  for (char c : line) {
    if (!keyFor(c, mod, key)) continue;
    if (key == prev) { sendReport(0, 0); n++; }
    sendReport(mod, key); n++;
    prev = key;
  }
  sendReport(0, 0); n++;
  Serial.printf("# typed %d reports, %d failed, last status %d (1=ok, 3=not subscribed, 5=no client)\n", n, kbdFails, kbdStatus);
}

// discover other scanners via their _ws._tcp mDNS advertisement
String scanNetwork() {
  if (!wifiUp) return "# wifi down, can't scan\n";
  String out = "SCANNER " + hostnameFromName(devName) + " " + WiFi.localIP().toString() + ":81 (self)\n";
  int n = MDNS.queryService("ws", "tcp");  // ponytail: blocking ~2-3s; fine for an on-demand command
  for (int i = 0; i < n; i++)
    out += "SCANNER " + MDNS.hostname(i) + " " + MDNS.address(i).toString() + ":" + MDNS.port(i) + "\n";
  return out;
}

void postWebhook(const char *uid) {
  if (!hookUrl.length()) return;
  HTTPClient http;
  WiFiClientSecure secure;
  WiFiClient plain;
  bool ok;
  if (hookUrl.startsWith("https")) {
    secure.setInsecure();  // ponytail: no cert validation; pin a CA if the endpoint matters
    ok = http.begin(secure, hookUrl);
  } else ok = http.begin(plain, hookUrl);
  if (!ok) { Serial.println("# webhook: bad url"); return; }
  http.addHeader("Content-Type", "application/json");
  String safeName = devName;  // a quote in the name would break the hand-built JSON
  safeName.replace("\\", ""); safeName.replace("\"", "'");
  char body[256];
  snprintf(body, sizeof(body), "{\"mac\":\"%s\",\"name\":\"%s\",\"ts\":%ld,\"card\":\"%s\"}",
           WiFi.macAddress().c_str(), safeName.c_str(), (long)time(nullptr), uid);
  // ponytail: blocking POST pauses scanning up to a few hundred ms; queue + task if that matters
  int code = http.POST(String(body));
  Serial.printf("# webhook -> %d\n", code);
  http.end();
}

// one command handler for serial and WebSocket; returns the response text
String handleCommand(const String &line) {
  if (line == "scan") return scanNetwork();
  if (line == "info") {
    char buf[256];
    snprintf(buf, sizeof(buf), "# fw=%s name=%s mode=%s ssid=%s wifi=%s ip=%s host=%s.local url=%s\n", FW_VERSION, devName.c_str(),
             mode.c_str(), wifiSsid.c_str(), wifiUp ? "up" : "down",
             wifiUp ? WiFi.localIP().toString().c_str() : "-",
             hostnameFromName(devName).c_str(), hookUrl.c_str());
    return String(buf);
  }
  int eq = line.indexOf('=');
  String key = eq > 0 ? line.substring(0, eq) : "";
  if (key == "name" || key == "ssid" || key == "pass" || key == "url" || key == "mode") {
    saveConfig(key.c_str(), line.substring(eq + 1));
    return "OK " + key + " (rebooting to apply)\n";
  }
  return "# commands: info | scan | name=X | ssid=X | pass=X | url=X | mode=keyboard/wifi/ble\n";
}

void startRadio();

void setup() {
  Serial.begin(115200);
  prefs.begin("cfg");
  char dflt[20];  // CardScanner-A1FB: last 2 MAC bytes so several scanners stay distinguishable
  uint64_t mac = ESP.getEfuseMac();
  snprintf(dflt, sizeof(dflt), "CardScanner-%02X%02X", (uint8_t)(mac >> 32), (uint8_t)(mac >> 40));
  devName = prefs.getString("name", dflt);
  wifiSsid = prefs.getString("ssid", "");
  wifiPass = prefs.getString("pass", "");
  hookUrl = prefs.getString("url", "");
  mode = prefs.getString("mode", "keyboard");  // anything but wifi/ble counts as keyboard

  Wire.begin(18, 20);
  nfc.begin();
  uint32_t ver = nfc.getFirmwareVersion();
  if (!ver) {
    Serial.println("# PN532 not found on SDA 18 / SCL 20 — scanning bus:");
    int found = 0;
    for (uint8_t a = 1; a < 127; a++) {
      Wire.beginTransmission(a);
      if (Wire.endTransmission() == 0) { Serial.printf("#   device ACKs at 0x%02X\n", a); found++; }
    }
    if (!found) Serial.println("#   nothing ACKs: check VCC/GND, SDA/SCL swapped, DIP switches (I2C: SW1 ON, SW2 OFF)");
    else Serial.println("#   PN532 should be 0x24: check DIP switches (I2C: SW1 ON, SW2 OFF)");
    while (1) delay(1000);  // ponytail: config-over-serial dead too until reader fixed; fine for a scanner
  }
  Serial.printf("# PN532 found, firmware %d.%d\n", (ver >> 16) & 0xFF, (ver >> 8) & 0xFF);
  nfc.SAMConfig();
  startRadio();
}

// BLE server: config service + card notify, plus a HID keyboard service in keyboard mode
void startBle(bool keyboard) {
  BLEDevice::init(devName.c_str());
  BLEServer *server = BLEDevice::createServer();
  server->setCallbacks(new ServerCallbacks());
  BLEService *service = server->createService(SERVICE_UUID);
  cardChar = service->createCharacteristic(
      CARD_CHAR_UUID, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_NOTIFY);
  cardChar->addDescriptor(new BLE2902());
  cardChar->setValue("");
  BLECharacteristic *ssidChar = service->createCharacteristic(SSID_CHAR_UUID, BLECharacteristic::PROPERTY_WRITE);
  ssidChar->setCallbacks(new ConfigWrite("ssid"));
  BLECharacteristic *passChar = service->createCharacteristic(PASS_CHAR_UUID, BLECharacteristic::PROPERTY_WRITE);
  passChar->setCallbacks(new ConfigWrite("pass"));
  BLECharacteristic *nameChar = service->createCharacteristic(
      NAME_CHAR_UUID, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE);
  nameChar->setValue(devName.c_str());
  nameChar->setCallbacks(new ConfigWrite("name"));
  BLECharacteristic *urlChar = service->createCharacteristic(
      URL_CHAR_UUID, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE);
  urlChar->setValue(hookUrl.c_str());
  urlChar->setCallbacks(new ConfigWrite("url"));
  BLECharacteristic *modeChar = service->createCharacteristic(
      MODE_CHAR_UUID, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE);
  modeChar->setValue(mode.c_str());
  modeChar->setCallbacks(new ConfigWrite("mode"));
  service->start();
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  if (keyboard) {
    BLESecurity *sec = new BLESecurity();  // hosts require bonding for HID; config chars stay open
    sec->setCapability(ESP_IO_CAP_NONE);
    sec->setAuthenticationMode(true, false, true);
    BLEDevice::setSecurityCallbacks(new SecurityLog());
    BLEHIDDevice *hid = new BLEHIDDevice(server);
    hid->manufacturer()->setValue("GatherMesh");
    hid->pnp(0x02, 0xe502, 0xa111, 0x0210);
    hid->hidInfo(0x00, 0x01);
    hid->reportMap((uint8_t *)KBD_REPORT_MAP, sizeof(KBD_REPORT_MAP));
    kbdInput = hid->inputReport(1);
    kbdInput->setCallbacks(new KbdStatus());
    hid->setBatteryLevel(100);
    hid->startServices();
    adv->setAppearance(0x03C1);  // HID keyboard
    adv->addServiceUUID(hid->hidService()->getUUID());
  }
  adv->addServiceUUID(SERVICE_UUID);
  adv->start();
  Serial.printf("# BLE advertising as %s (%s)\n", devName.c_str(), keyboard ? "keyboard" : "config");
}

void startRadio() {
  // mode=wifi: try WiFi for 10s, fall back to plain BLE. mode=ble: config-only BLE. else: BLE keyboard
  if (mode != "wifi") {
    startBle(mode != "ble");
    return;
  }
  if (wifiSsid.length()) {
    WiFi.begin(wifiSsid.c_str(), wifiPass.c_str());
    Serial.printf("# connecting to %s", wifiSsid.c_str());
    for (int i = 0; i < 20 && WiFi.status() != WL_CONNECTED; i++) { delay(500); Serial.print("."); }
    Serial.println();
    if (WiFi.status() == WL_CONNECTED) {
      wifiUp = true;
      configTime(0, 0, "pool.ntp.org");  // UTC epoch for webhook timestamps
      String host = hostnameFromName(devName);
      MDNS.begin(host.c_str());
      MDNS.addService("ws", "tcp", 81);
      ws.onEvent([](uint8_t num, WStype_t type, uint8_t *payload, size_t len) {
        if (type == WStype_TEXT) {
          String reply = handleCommand(String((char *)payload, len));
          ws.sendTXT(num, reply);
        }
      });
      ws.begin();
      Serial.printf("# WiFi up: ws://%s.local:81 (%s), BLE off\n", host.c_str(), WiFi.localIP().toString().c_str());
      return;
    }
    Serial.println("# WiFi failed — falling back to BLE");
    WiFi.mode(WIFI_OFF);
  } else {
    Serial.println("# mode=wifi but no ssid set — set ssid=/pass= via serial or BLE");
  }
  startBle(false);
}

void loop() {
  if (wifiUp) ws.loop();

  static String line;
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') { if (line.length()) Serial.print(handleCommand(line)); line = ""; }
    else line += c;
  }

  if (rebootAt && millis() > rebootAt) ESP.restart();

  uint8_t uid[7], uidLen;
  if (nfc.readPassiveTargetID(PN532_MIFARE_ISO14443A, uid, &uidLen, 100)) {
    char uidStr[22];
    char *p = uidStr;
    for (uint8_t i = 0; i < uidLen; i++)
      p += sprintf(p, "%02X%s", uid[i], i < uidLen - 1 ? ":" : "");
    // debounce: same card fires at most once per 2s, measured from the last *emitted* scan
    // (stamping on every read let rapid re-taps push the window out forever)
    static String lastUid;
    static uint32_t lastMs = 0;
    if (lastUid != uidStr || millis() - lastMs > 2000) {
      Serial.printf("CARD %s\n", uidStr);
      if (cardChar) { cardChar->setValue(uidStr); cardChar->notify(); }
      if (kbdInput) typeLine(uidStr);
      if (wifiUp) {
        ws.broadcastTXT(uidStr);
        postWebhook(uidStr);
      }
      lastUid = uidStr;
      lastMs = millis();
    }
  }
}
