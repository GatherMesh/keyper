#pragma once
// NimBLE central implementation of BleTransport. Scans for the lock (by MAC, or by
// advertised service UUID 0x1910 when the MAC is empty — the iOS case), connects,
// discovers service 0x1910, and subscribes to fff4 notifications.
// API targets NimBLE-Arduino 2.x.
#include <functional>
#include <memory>
#include <string>

#include "transport.h"

class NimBLEClient;
class NimBLERemoteCharacteristic;
class NimBLEAddress;

namespace ttlock {

class NotificationSink;

class NimBleTransport : public BleTransport {
 public:
  explicit NimBleTransport(const std::string& mac);

  bool connect() override;
  void disconnect() override;

  // Seed the lock's BLE address (from a prior sighting scan) so connect() skips
  // its own 8s discovery scan — the gateway already knows where every lock is.
  void useKnownAddress(const std::string& addrStr, uint8_t addrType);

  bool isConnected() override;
  bool write(const Bytes& frame) override;
  void onNotify(std::function<void(const uint8_t*, size_t)> cb) override;

 private:
  // Active-scan for this lock (by cached/known address, or by advertised service
  // 0x1910 when we have neither — the iOS case). Returns true and fills `out` when
  // it turns up. Doubles as an ADVERT SYNC: many TTLocks only accept a connection
  // in the window just after they advertise, so connecting straight off the back
  // of a scan hit is what actually establishes the link.
  bool findLock(NimBLEAddress& out, uint32_t seconds);

  std::string mac_;
  NimBLEClient* client_ = nullptr;
  NimBLERemoteCharacteristic* writeChar_ = nullptr;
  NimBLERemoteCharacteristic* notifyChar_ = nullptr;
  std::shared_ptr<NotificationSink> sink_;
  // Cached lock address so reconnects skip the slow scan.
  bool haveAddr_ = false;
  std::string cachedAddrStr_;
  uint8_t cachedAddrType_ = 0;
  // A previous connect() failed, so re-sync with an advertisement before the next
  // attempt instead of connecting cold on the cached address.
  bool lastFailed_ = false;
  bool triedFast_ = false;
};

}  // namespace ttlock
