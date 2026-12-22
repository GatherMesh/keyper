// OTA safety net — makes a bad image roll itself back instead of stranding a gateway.
//
// Flashing is already safe (idle slot + MD5). What this covers is the image that
// flashes fine but can't do its job: crash-loops, hangs, can't join WiFi, can't reach
// the API. The bootloader has app-rollback enabled (CONFIG_APP_ROLLBACK_ENABLE), so a
// freshly flashed image boots in PENDING_VERIFY and stays there until someone marks
// it valid; a reset while still pending boots the previous image instead. The
// Arduino core would mark it valid before setup() runs — we defer that
// (verifyRollbackLater) until the image has proven itself: a successful POST /jobs.
//
//   boot ─► otaGuardBegin()  arms a deadline task: still pending after
//                            OTA_CONFIRM_DEADLINE_MS → invalidate + reboot (rollback)
//        ─► first 200 from POST /jobs → otaConfirm()  (mark valid, done)
//
// A crash-loop needs no deadline (each reset is a rollback opportunity); the
// deadline task handles the image that boots but never reaches the API, whatever
// loop it's stuck in (even the provisioning portal). The task watchdog (main.cpp)
// handles the image that hangs without yielding.
//
// After a rollback the OLD image boots. It must (a) tell the backend which version
// failed so the admin sees it and the pin is cleared, and (b) not re-flash that
// version in the meantime. downloadAndFlash() records the version it is about to
// boot in NVS (otaNotePending); whichever image boots next compares it to its own
// FW_VERSION — a mismatch means "that version was rolled back". That version is also
// remembered as known-bad (otaRefused) so a stale pin can't flash it again.
#pragma once
#include <string>

namespace gw {

// Call first thing in setup(). Reads the NVS note, arms the deadline.
void otaGuardBegin();
// The running image has not been confirmed yet (still PENDING_VERIFY).
bool otaPending();
// Mark the running image valid (idempotent). Call once the backend answered 200.
void otaConfirm();
// Remember which version is about to be booted (call right before the reboot).
void otaNotePending(const std::string& version);
// True if `version` is the one this gateway last rolled back from. Independent of
// the backend clearing the pin: the device itself never re-flashes a known-bad image
// (until some OTHER version has been flashed and confirmed).
bool otaRefused(const std::string& version);
// The version a previous OTA rolled back from, "" if none. Report it, then clear.
std::string otaFailedVersion();
void otaClearFailed();

}  // namespace gw
