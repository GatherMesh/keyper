#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <mutex>
#include <utility>

namespace ttlock {

// NimBLE may deliver a final notification after deleteClient() returns. Each
// subscription owns its own sink. Closing waits for any in-flight delivery and
// detaches the job before its parser, mutex or credentials can be destroyed.
class NotificationSink {
 public:
  using Callback = std::function<void(const uint8_t*, size_t)>;
  explicit NotificationSink(Callback cb) : callback_(std::move(cb)) {}

  void deliver(const uint8_t* data, size_t len) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (callback_) callback_(data, len);
  }

  void close() {
    std::lock_guard<std::mutex> lock(mutex_);
    callback_ = nullptr;
  }

 private:
  std::mutex mutex_;
  Callback callback_;
};

}  // namespace ttlock
