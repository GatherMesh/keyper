#pragma once
// Platform abstraction boundary — port of the BleTransport interface in
// src/ttlock-core/transport.ts. The NimBLE central implementation lives in
// ble_transport.{h,cpp}; the lock orchestration depends only on this interface.
#include <functional>

#include "bytes.h"

namespace ttlock {

class BleTransport {
 public:
  virtual ~BleTransport() {}
  // Connect, discover service 0x1910, subscribe to fff4 notifications.
  virtual bool connect() = 0;
  virtual void disconnect() = 0;
  // True only while the BLE link is actually up (TTLock drops it after each operation).
  virtual bool isConnected() = 0;
  // Write a full command frame to fff2 (handles 20-byte MTU chunking internally).
  virtual bool write(const Bytes& frame) = 0;
  // Register a callback for raw notification chunks arriving on fff4.
  virtual void onNotify(std::function<void(const uint8_t*, size_t)> cb) = 0;
};

}  // namespace ttlock
