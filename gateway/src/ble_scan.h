#pragma once
// BLE sighting scan for the gateway loop. The serial build only ever connected to
// one known lock; a gateway instead surveys every TTLock in range each cycle and
// reports (mac, rssi) to the control plane, which decides what work to hand back.
#include <cstdint>
#include <string>
#include <vector>

namespace gw {

struct Sighting {
  std::string mac;      // advertised address, "aa:bb:cc:dd:ee:ff" (backend canonicalises)
  int rssi;             // dBm
  std::string addr;     // NimBLE address string (same as mac), kept for fast reconnect
  uint8_t addrType = 0; // public/random — needed to reconnect without re-scanning
  std::string name;     // advertised local name, e.g. "B35_adwada" (may be empty). The
                        // backend keys the MAC↔name pair so an iOS phone — which only
                        // sees the name, never the MAC — can identify a known lock.
  // From the manufacturer-data flags byte (bit 0x04, per the TTLock SDK's
  // ExtendedBluetoothDevice): true = no admin yet (pairing mode, adoptable).
  // -1 = adv had no parseable TTLock manufacturer data.
  int8_t settingMode = -1;
};

// Parse the TTLock manufacturer-data field (raw AD 0xFF payload). Returns -1 when
// it isn't a TTLock advert, else 0/1 for the setting-mode flag.
int8_t ttlockSettingMode(const std::string& mfg);

// Active-scan for `seconds`; returns every device advertising the TTLock service
// 0x1910. Requires NimBLEDevice::init() to have run already.
std::vector<Sighting> scanLocks(uint32_t seconds);

}  // namespace gw
