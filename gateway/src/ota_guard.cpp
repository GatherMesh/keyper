#include "ota_guard.h"

#include <Arduino.h>
#include <Preferences.h>
#include <esp_ota_ops.h>

#include "config.h"
#include "gwlog.h"

// How long a freshly flashed image gets to reach the backend before it is judged
// broken and rolled back. Generous: covers a slow AP reboot after power-cycling a
// site, but short enough that a dead image is gone within the hour.
#ifndef OTA_CONFIRM_DEADLINE_MS
#define OTA_CONFIRM_DEADLINE_MS 600000UL  // 10 min
#endif

// Tell the Arduino core NOT to auto-validate the image in initArduino() (weak hook).
extern "C" bool verifyRollbackLater() { return true; }

namespace gw {

static const char* kNs = "keyper";
static const char* kKey = "ota_pend";  // version we are about to boot (unreported rollback if ≠ ours)
static const char* kBad = "ota_bad";   // version we rolled back from — never flash it again
static std::string g_failed;
static std::string g_bad;

static String nvsGet(const char* key) {
  Preferences p;
  p.begin(kNs, true);
  String v = p.isKey(key) ? p.getString(key, "") : "";
  p.end();
  return v;
}
static void nvsSet(const char* key, const char* value) {
  Preferences p;
  p.begin(kNs, false);
  if (value && *value) p.putString(key, value);
  else if (p.isKey(key)) p.remove(key);
  p.end();
}

bool otaPending() {
  const esp_partition_t* running = esp_ota_get_running_partition();
  esp_ota_img_states_t st;
  return esp_ota_get_state_partition(running, &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY;
}

static void deadlineTask(void*) {
  vTaskDelay(pdMS_TO_TICKS(OTA_CONFIRM_DEADLINE_MS));
  if (otaPending()) {
    Log.printf("[ota] v%s never confirmed within %lus — rolling back\n", FW_VERSION,
               (unsigned long)(OTA_CONFIRM_DEADLINE_MS / 1000));
    delay(200);
    esp_ota_mark_app_invalid_rollback_and_reboot();  // does not return
  }
  vTaskDelete(nullptr);
}

void otaGuardBegin() {
  String noted = nvsGet(kKey);
  if (noted.length() && noted != FW_VERSION) {
    g_failed = noted.c_str();
    nvsSet(kBad, noted.c_str());
    Log.printf("[ota] previous OTA to v%s was rolled back — now on v%s\n", g_failed.c_str(), FW_VERSION);
  }
  g_bad = nvsGet(kBad).c_str();
  if (g_bad == FW_VERSION) {  // serial-flashed the "bad" version on purpose: it is fine now
    g_bad.clear();
    nvsSet(kBad, nullptr);
  }
  if (otaPending()) {
    Log.printf("[ota] v%s booted unconfirmed — must reach the backend within %lus\n", FW_VERSION,
               (unsigned long)(OTA_CONFIRM_DEADLINE_MS / 1000));
    xTaskCreate(deadlineTask, "ota_deadline", 4096, nullptr, 1, nullptr);
  }
}

void otaConfirm() {
  if (!otaPending()) return;
  if (esp_ota_mark_app_valid_cancel_rollback() != ESP_OK) {
    Log.println("[ota] mark_app_valid failed");
    return;
  }
  Log.printf("[ota] v%s confirmed valid\n", FW_VERSION);
  nvsSet(kKey, nullptr);
  g_bad.clear();  // a different image proved good; the old failure is history
  nvsSet(kBad, nullptr);
}

void otaNotePending(const std::string& version) { nvsSet(kKey, version.c_str()); }

bool otaRefused(const std::string& version) {
  if (g_bad.empty() || version != g_bad) return false;
  Log.printf("[ota] refusing v%s — it was rolled back; pin a different version\n", version.c_str());
  return true;
}

std::string otaFailedVersion() { return g_failed; }

void otaClearFailed() {
  if (g_failed.empty()) return;
  g_failed.clear();
  nvsSet(kKey, nullptr);
}

}  // namespace gw
