#include "gwlog.h"

#include <esp_log.h>

#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <iterator>

namespace gw {

LogTee Log;

bool bleTxLog = false;

// ponytail: retain only the newest 64 lines (~12KB of text at the cap).
// Serial keeps every line; use persistent storage if longer offline history is needed.
static constexpr size_t MAX_LINES = 64;
static constexpr size_t MAX_LINE = 180;

void LogTee::begin(unsigned long baud) {
  mx_ = xSemaphoreCreateMutex();
  Serial.begin(baud);
#if CONFIG_IDF_TARGET_ESP32C6 && ARDUINO_USB_MODE && ARDUINO_USB_CDC_ON_BOOT
  // An attached but unread USB console can block each log for two seconds.
  // Drop serial output under backpressure. The portal ring still gets it.
  Serial.setTxTimeoutMs(0);
#endif
}

size_t LogTee::write(uint8_t c) { return write(&c, 1); }

size_t LogTee::write(const uint8_t* buffer, size_t size) {
  ingest((const char*)buffer, size, /*toSerial=*/true);
  return size;
}

void LogTee::capture(const char* text, size_t len) {
  ingest(text, len, /*toSerial=*/false);
}

void LogTee::ingest(const char* data, size_t len, bool toSerial) {
  if (toSerial) Serial.write((const uint8_t*)data, len);
  if (!mx_) return;  // pre-begin() output: serial only
  xSemaphoreTake(mx_, portMAX_DELAY);
  for (size_t i = 0; i < len; i++) {
    const char ch = data[i];
    if (ch == '\n') {
      pushLine();
    } else if (ch != '\r' && cur_.size() < MAX_LINE) {
      cur_ += ch;
    }
  }
  xSemaphoreGive(mx_);
}

void LogTee::pushLine() {
  if (cur_.empty()) return;  // don't ship blank lines
  // Stamp each line with UTC wall clock once NTP has landed, otherwise with
  // uptime — so a log from before the first sync is still ordered and readable.
  char stamp[16];
  const time_t now = time(nullptr);
  if (now > 1609459200) {  // 2021-01-01 — same sanity epoch as syncTime()
    struct tm tmv;
    gmtime_r(&now, &tmv);
    snprintf(stamp, sizeof(stamp), "%02d:%02d:%02d ", tmv.tm_hour, tmv.tm_min, tmv.tm_sec);
  } else {
    snprintf(stamp, sizeof(stamp), "+%lus ", millis() / 1000);
  }
  if (lines_.size() >= MAX_LINES) lines_.erase(lines_.begin());
  lines_.push_back(std::string(stamp) + cur_);
  cur_.clear();
}

std::vector<std::string> LogTee::take(size_t maxLines) {
  std::vector<std::string> out;
  if (!mx_) return out;
  xSemaphoreTake(mx_, portMAX_DELAY);
  pushLine();  // flush a trailing partial line so nothing is held back a cycle
  if (maxLines >= lines_.size()) {
    out.swap(lines_);
  } else {
    // Take the oldest `maxLines`; keep the tail for the next upload.
    out.assign(std::make_move_iterator(lines_.begin()),
               std::make_move_iterator(lines_.begin() + maxLines));
    lines_.erase(lines_.begin(), lines_.begin() + maxLines);
  }
  xSemaphoreGive(mx_);
  return out;
}

void LogTee::putBack(std::vector<std::string>&& lines) {
  if (!mx_ || lines.empty()) return;
  xSemaphoreTake(mx_, portMAX_DELAY);
  lines.insert(lines.end(), std::make_move_iterator(lines_.begin()),
               std::make_move_iterator(lines_.end()));
  if (lines.size() > MAX_LINES) lines.erase(lines.begin(), lines.end() - MAX_LINES);
  lines_.swap(lines);
  xSemaphoreGive(mx_);
}

bool LogTee::empty() {
  if (!mx_) return true;
  xSemaphoreTake(mx_, portMAX_DELAY);
  const bool e = lines_.empty() && cur_.empty();
  xSemaphoreGive(mx_);
  return e;
}

// ── ESP-IDF log capture ──────────────────────────────────────────────────────

static vprintf_like_t s_prevVprintf = nullptr;

static int idfVprintf(const char* fmt, va_list args) {
  // Format into our own buffer with a COPY — the previous handler still needs the
  // original va_list to do the actual serial write.
  va_list copy;
  va_copy(copy, args);
  char buf[192];
  const int n = vsnprintf(buf, sizeof(buf), fmt, copy);
  va_end(copy);
  if (n > 0) Log.capture(buf, strnlen(buf, sizeof(buf)));
  return s_prevVprintf ? s_prevVprintf(fmt, args) : n;
}

void installIdfLogCapture() {
  if (!s_prevVprintf) s_prevVprintf = esp_log_set_vprintf(idfVprintf);
}

}  // namespace gw
