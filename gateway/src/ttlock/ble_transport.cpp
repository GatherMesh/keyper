#include "ble_transport.h"

#include <algorithm>

#include <Arduino.h>
#include <NimBLEDevice.h>

#include "constants.h"
#include "notification_sink.h"
#include "gwlog.h"

namespace ttlock {

// Scan budgets. Deliberately short: a scan runs with the coex arbiter holding BLE
// priority, so every second spent scanning is a second the WiFi station is missing
// beacons — long scan loops here were knocking the gateway off WiFi for minutes
// after a failed job. DISCOVER is the cold path (no cached address); RESYNC is the
// "wait for the next advert" hop between retries.
static constexpr uint32_t SCAN_DISCOVER_SECONDS = 4;
static constexpr uint32_t SCAN_RESYNC_SECONDS = 3;
// Cap a connect attempt (NimBLE's default is 30s — long enough to block the loop
// past the job lease and starve WiFi with nothing to show for it).
static constexpr uint32_t CONNECT_TIMEOUT_MS = 6000;  // NimBLE 2.x takes ms (1.x took seconds)
// Supervision timeout, in 10ms units. NimBLE defaults to 4s; WiFi bursts on the
// shared radio routinely mute the link for longer than that, which showed up as
// "link lost mid-job" and half-applied batches. 10s rides them out.
// (Calibration knob: lower it if a genuinely dead lock should be noticed sooner.)
static constexpr uint16_t SUPERVISION_TIMEOUT_10MS = 1000;

NimBleTransport::NimBleTransport(const std::string& mac) : mac_(mac) {}

bool NimBleTransport::findLock(NimBLEAddress& out, uint32_t seconds) {
  NimBLEScan* scan = NimBLEDevice::getScan();
  const bool haveTarget = haveAddr_ || !mac_.empty();
  // An address is already in the advert. Only UUID discovery needs a scan
  // response. Listen continuously during this short, job-specific resync.
  scan->setActiveScan(!haveTarget);
  scan->setInterval(45);
  scan->setWindow(haveTarget ? 45 : 15);
  scan->clearResults();
  NimBLEScanResults results = scan->getResults(seconds * 1000, false);  // blocking

  // Match by address when we know one (cached from a sighting, or config'd MAC);
  // fall back to "first device advertising 0x1910" only when we have no address at
  // all (iOS peers expose a CoreBluetooth UUID, never a MAC).
  const NimBLEAddress want =
      haveAddr_ ? NimBLEAddress(cachedAddrStr_, cachedAddrType_)
                : (mac_.empty() ? NimBLEAddress() : NimBLEAddress(mac_, BLE_ADDR_PUBLIC));
  bool found = false;
  for (int i = 0; i < results.getCount() && !found; i++) {
    const NimBLEAdvertisedDevice& d = *results.getDevice(i);
    const bool hit = haveTarget ? (d.getAddress() == want)
                                : d.isAdvertisingService(NimBLEUUID(SERVICE_UUID_SHORT));
    if (hit) {
      out = d.getAddress();
      found = true;
    }
  }
  scan->clearResults();
  return found;
}

void NimBleTransport::useKnownAddress(const std::string& addrStr, uint8_t addrType) {
  cachedAddrStr_ = addrStr;
  cachedAddrType_ = addrType;
  haveAddr_ = true;
}

void NimBleTransport::onNotify(std::function<void(const uint8_t*, size_t)> cb) {
  if (sink_) sink_->close();
  sink_ = std::make_shared<NotificationSink>(std::move(cb));
}

bool NimBleTransport::connect() {
  if (!NimBLEDevice::isInitialized()) NimBLEDevice::init("keyper-gw");
  // Drive the radio at full power — locks are often heard at −70 dBm or weaker,
  // and the extra link margin makes the difference between a connection that
  // establishes and an HCI 0x3E ("connection failed to be established").
  // Per-chip ceiling: classic ESP32 tops out at +9; the C6 controller takes +20;
  // the C6 controller rejects ESP_PWR_LVL_P20 with ESP_ERR_INVALID_ARG (the
  // "esp_ble_tx_power_set: rc=258" x3 seen on every connect), so ask for +15 there.
  // The +9 fallback is the "still wrong" tell — if NimBLE logs rc=258, lower the level.
#if CONFIG_IDF_TARGET_ESP32
  constexpr int8_t TX_DBM = 9;
#elif CONFIG_IDF_TARGET_ESP32C6
  constexpr int8_t TX_DBM = 15;
#else
  constexpr int8_t TX_DBM = 20;
#endif
  if (!NimBLEDevice::setPower(TX_DBM)) NimBLEDevice::setPower(9);

  // Clean up any stale client from a previous (now-dropped) connection — the lock drops the link
  // after each operation, so reconnecting is the normal path, not the exception.
  if (client_) {
    NimBLEDevice::deleteClient(client_);
    client_ = nullptr;
  }
  writeChar_ = nullptr;
  notifyChar_ = nullptr;

  // A wake can precede the first scan or follow a missed advert. Try the
  // same public address that findLock would match, without waiting out a
  // four-second discovery window. Preserve the observed type when available.
  NimBLEAddress addr;
  const bool knew = haveAddr_;
  bool direct = false;
#if CONFIG_IDF_TARGET_ESP32C6
  direct = !knew && !lastFailed_ && mac_.size() == 17;
#endif
  // After a fast connection failure, retry once with the original parameters
  // directly at the cached address. A further failure needs an advert resync.
  if (direct) {
    addr = NimBLEAddress(mac_, BLE_ADDR_PUBLIC);
  } else if (!knew || (lastFailed_ && !triedFast_)) {
    if (!findLock(addr, knew ? SCAN_RESYNC_SECONDS : SCAN_DISCOVER_SECONDS)) {
      // Not advertising: the lock is asleep. Fail now instead of burning a connect
      // timeout on it — the job stays pending and retries on the next claim.
      lastFailed_ = true;
      return false;
    }
    cachedAddrStr_ = addr.toString();
    cachedAddrType_ = addr.getType();
    haveAddr_ = true;
    if (!knew) gw::Log.printf("[ble] found lock at %s\n", cachedAddrStr_.c_str());
  } else {
    addr = NimBLEAddress(cachedAddrStr_, cachedAddrType_);
  }

  // The initiator and an active scanner contend for the single radio on the
  // ESP32-C6; a scan still running when we issue the connect is a common source of
  // failed establishment. Make sure scanning is stopped first.
  NimBLEDevice::getScan()->stop();

  // Shorter intervals reduce the wait between GATT discovery, writes and
  // replies. Retain the original parameters for discovery and resync.
  bool fast = false;
#if CONFIG_IDF_TARGET_ESP32C6
  fast = (knew || direct) && !lastFailed_;
#endif
  triedFast_ = fast;
  lastFailed_ = true;  // cleared once the link is fully up, below
  client_ = NimBLEDevice::createClient();
  if (!client_) return false;  // previous client may still be disconnecting
  client_->setConnectTimeout(CONNECT_TIMEOUT_MS);
  // Units are 1.25 ms. Request 15–20 ms on the fast path, otherwise 30–50 ms.
  if (fast) {
    // Stay on each advertising channel for 40 ms (64 x 0.625 ms).
    client_->setConnectionParams(12, 16, 0, SUPERVISION_TIMEOUT_10MS, 64, 64);
    client_->setConnectRetries(0);  // the job loop already performs bounded retries
  } else {
    client_->setConnectionParams(24, 40, 0, SUPERVISION_TIMEOUT_10MS);
  }
#if CONFIG_BT_NIMBLE_EXT_ADV
  if (fast) client_->setConnectPhy(BLE_GAP_LE_PHY_1M_MASK);
#endif
  gw::Log.printf("[ble] connecting to %s (type %u)\n", addr.toString().c_str(), addr.getType());
  const uint32_t started = millis();
  // The legacy lock protocol uses 20-byte writes, which fit the default ATT
  // MTU. Skip the extra MTU exchange on the first attempt.
  if (!client_->connect(addr, true, false, !fast)) {
    // NimBLE's own diagnostics go to printf, not the log tee, so they never reach
    // the portal — restate the host/HCI error in a line we control. 574 = HCI 0x3E
    // "connection failed to establish" (the lock stopped listening); 7 = ENOTCONN.
    gw::Log.printf("[ble] connect refused (rc=%d)\n", client_->getLastError());
    NimBLEDevice::deleteClient(client_);
    client_ = nullptr;
    return false;
  }

  const uint32_t linked = millis();
  NimBLERemoteService* svc = client_->getService(NimBLEUUID(SERVICE_UUID_SHORT));
  if (!svc) {
    gw::Log.printf("[ble] service 0x%04x not found (rc=%d)\n", SERVICE_UUID_SHORT,
                   client_->getLastError());
    disconnect();
    return false;
  }
  writeChar_ = svc->getCharacteristic(NimBLEUUID(WRITE_UUID_SHORT));
  notifyChar_ = svc->getCharacteristic(NimBLEUUID(NOTIFY_UUID_SHORT));
  if (!writeChar_ || !notifyChar_) {
    gw::Log.printf("[ble] characteristics missing (write=%d notify=%d rc=%d)\n",
                   writeChar_ != nullptr, notifyChar_ != nullptr, client_->getLastError());
    disconnect();
    return false;
  }

  bool useNotify = notifyChar_->canNotify();
  bool sub = notifyChar_->subscribe(
      useNotify,
      [sink = sink_](NimBLERemoteCharacteristic*, uint8_t* data, size_t len, bool) {
        if (sink) sink->deliver(data, len);
      });
  gw::Log.printf("[ble] connected (mtu=%d, subscribe=%d, link=%ums, discovery=%ums)\n",
                 client_->getMTU(), sub, unsigned(linked - started), unsigned(millis() - linked));
  if (!sub) {
    disconnect();
    return false;
  }
  // subscribe() waits for a CCCD write acknowledgement. Allow three more
  // connection intervals on the fast path, or the full legacy settling time.
  delay(fast ? 60 : 300);
  if (direct) useKnownAddress(addr.toString(), addr.getType());
  lastFailed_ = false;
  return true;
}

bool NimBleTransport::isConnected() { return client_ != nullptr && client_->isConnected(); }

void NimBleTransport::disconnect() {
  if (sink_) sink_->close();
  sink_.reset();
  if (client_) {
    // deleteClient initiates the asynchronous disconnect itself.
    NimBLEDevice::deleteClient(client_);
    client_ = nullptr;
  }
  writeChar_ = nullptr;
  notifyChar_ = nullptr;
}

bool NimBleTransport::write(const Bytes& frame) {
  if (!writeChar_) return false;
  // TTLock firmware terminates each command with CRLF (0x0D 0x0A) after the CRC. Without it the
  // lock never sees a "complete" frame: it stays silent and then drops the link. (This is the one
  // thing the working Capacitor adapter does that we were missing.) Append, then chunk at 20 bytes.
  Bytes out = frame;
  out.push_back(0x0d);
  out.push_back(0x0a);
  // TTLock firmware assumes the BLE-4.0 20-byte payload and DISCONNECTS on a larger single ATT
  // write, even when the negotiated MTU is bigger — so always chunk at 20 (like the Capacitor
  // adapter's fixed MTU_CHUNK), and pace the chunks so the terminator chunk isn't dropped.
  // Use ACKNOWLEDGED writes (response=true): write-without-response is unacknowledged and can be
  // silently dropped on the ESP32, leaving the lock without a complete frame (it then stays mute).
  // With-response confirms each 20-byte chunk landed before sending the next.
  const size_t CHUNK = 20;
  for (size_t off = 0; off < out.size(); off += CHUNK) {
    size_t n = std::min(CHUNK, out.size() - off);
    if (!writeChar_->writeValue(out.data() + off, n, /*response=*/true)) return false;
  }
  return true;
}

}  // namespace ttlock
