#pragma once
// Serial log tee. Everything the firmware prints goes to USB serial AND into a
// small in-RAM ring buffer, which main.cpp uploads to the control plane every
// LOG_UPLOAD_MS (POST /gateway-logs). The portal shows it under each gateway's
// page → Logging, so a deployed gateway's log is readable without a cable.
//
// Two intake paths:
//   • Print interface  — our own gw::Log.printf/println calls (tee'd to serial here)
//   • capture()        — the ESP-IDF logger (NimBLE's "status=574" / "rc=7" lines,
//                        which explain most BLE failures). The IDF's own handler
//                        already writes those to serial, so capture() only buffers.
#include <Arduino.h>

#include <string>
#include <vector>

namespace gw {

class LogTee : public Print {
 public:
  void begin(unsigned long baud);

  size_t write(uint8_t c) override;
  size_t write(const uint8_t* buffer, size_t size) override;

  // Buffer text WITHOUT echoing it to serial (for output serial already carries).
  void capture(const char* text, size_t len);

  // Hand the buffered lines over (oldest first) and clear the buffer.
  // Hand over up to `maxLines` of the oldest buffered lines (all of them by
  // default), clearing what's handed over and LEAVING the rest. Bounding the batch
  // is what keeps a long backlog from being serialized in one heap-spiking POST.
  std::vector<std::string> take(size_t maxLines = SIZE_MAX);
  // Return lines a failed upload couldn't deliver, ahead of anything logged since.
  void putBack(std::vector<std::string>&& lines);
  bool empty();

 private:
  void ingest(const char* data, size_t len, bool toSerial);
  void pushLine();  // caller holds mx_

  SemaphoreHandle_t mx_ = nullptr;
  std::vector<std::string> lines_;
  std::string cur_;
};

extern LogTee Log;

// Gates the per-frame BLE traces ([tx]/[rx] in ttlock/lock.cpp). Admin-editable
// via the portal's "BLE transmission logging" toggle (GET /gateway-config);
// main.cpp applies + persists it alongside the loop-timing cadence.
extern bool bleTxLog;

// Route ESP-IDF log output through Log.capture() as well. Call once at boot.
void installIdfLogCapture();

}  // namespace gw
