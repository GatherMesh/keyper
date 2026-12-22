#include "ble_scan.h"
#include "mqtt_wake.h"
#include "mesh.h"
#include "gwlog.h"

#include <Arduino.h>
#include <NimBLEDevice.h>

#include "ttlock/constants.h"

static_assert(CONFIG_BT_NIMBLE_MAX_CONNECTIONS == 1, "gateway uses one BLE client");
static_assert(!CONFIG_BT_NIMBLE_ROLE_PERIPHERAL && !CONFIG_BT_NIMBLE_ROLE_BROADCASTER,
              "gateway only scans and connects to locks");

namespace gw {

// Layout (payload offsets, from ExtendedBluetoothDevice.initial()):
//   [0]=protocolType [1]=protocolVersion. protocol 5/ver 3: flags at [3];
//   otherwise type/ver are re-read at [4]/[5] and flags sit at [8].
//   flags: bit0 = unlocked, bit2 = setting mode (no admin), bit3 = touch.
int8_t ttlockSettingMode(const std::string& mfg) {
  if (mfg.size() < 2) return -1;
  const uint8_t type = mfg[0], ver = mfg[1];
  const size_t at = (type == 5 && ver == 3) ? 3 : 8;
  if (mfg.size() <= at) return -1;
  return (mfg[at] & 0x04) ? 1 : 0;
}

std::vector<Sighting> scanLocks(uint32_t seconds) {
  std::vector<Sighting> out;
  NimBLEScan* scan = NimBLEDevice::getScan();
  scan->setActiveScan(true);  // active scan so we see service UUIDs in scan-rsp
  // While subscribed we scan only once a minute. Use a wider listening
  // window to catch infrequent adverts, keeping gaps for Wi-Fi and MQTT.
  const bool infrequent = mqttSubscribed();
  scan->setInterval(infrequent ? 60 : 45);
  scan->setWindow(infrequent ? 40 : 15);
  if (!scan->start(seconds * 1000, false)) return out;
  while (scan->isScanning()) {
    // Discovery is asynchronous. Keep the relay serving the satellite's
    // follow-up claim and report even when the wake crosses a log upload.
    // This runs on the loop task, never in a BLE callback or lock session.
    if (mesh::relay() && time(nullptr) > 1609459200) {
      if (mesh::forwardPending()) gw::Log.println("[mesh] wake during discovery");
      mesh::service();
    } else mesh::pollWake();
    if (wakePending() && scan->stop()) break;
    delay(50);
  }
  NimBLEScanResults results = scan->getResults();
  for (int i = 0; i < results.getCount(); i++) {
    const NimBLEAdvertisedDevice& d = *results.getDevice(i);
    if (!d.isAdvertisingService(NimBLEUUID(ttlock::SERVICE_UUID_SHORT))) continue;
    Sighting s;
    s.addr = d.getAddress().toString();
    s.addrType = d.getAddress().getType();
    s.mac = s.addr;
    s.rssi = d.getRSSI();
    if (d.haveName()) s.name = d.getName();  // advertised local name (the iOS-visible id)
    if (d.haveManufacturerData()) s.settingMode = ttlockSettingMode(d.getManufacturerData());
    out.push_back(s);
  }
  scan->clearResults();
  return out;
}

}  // namespace gw
