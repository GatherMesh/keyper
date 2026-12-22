#pragma once
//
// ── Keyper gateway configuration ───────────────────────────────────────────────
// Copy this file to `config.h` and fill in YOUR values, then build & flash.
//   cp include/config.example.h include/config.h
//   $EDITOR include/config.h
// `config.h` is gitignored (it may hold bench credentials).
//
// Unlike the serial-console build, this firmware is a fleet GATEWAY: it polls the
// Keyper control-plane HTTP API, claims jobs, applies them to nearby locks over
// BLE, and reports results. See README.md for the full loop.

#include <cstdint>

// WiFi: no baked-in networks. On first boot or after a reset the
// gateway opens its captive portal ("keyper-gw-xxxx") to take an SSID/password;
// the backend then pushes the fleet list via GET /wifi. See src/provision.h.

// ─────────────────────────────────────────────────────────────────────────────
// 2. Control-plane API — where this gateway fetches work from.
//    HTTPS only, no trailing slash. For a local emulator, use an HTTPS proxy
//    with a certificate trusted by the device.
// ─────────────────────────────────────────────────────────────────────────────
#define GATEWAY_API_BASE "https://keyper.example.invalid/api"

// The id this gateway presents to the backend (fleet UI; keys candidacy + leases).
// LEAVE EMPTY to derive it from the device's WiFi MAC (`gw-aabbccddeeff`) — a unique,
// hardware-burned id that's stable across reboots and OTA, so ONE firmware image can
// serve the whole fleet (each device self-identifies). Only set a value here for a
// bench/one-off device you flash individually — a non-empty id gets baked into the
// image, so an OTA of that image would hand every device the same id. Give it a
// friendly display name in the admin UI instead of hard-coding one here.
#define GATEWAY_ID ""

// Bearer key: NOT baked in. Entered on the captive setup portal (Settings → API
// keys in the admin UI mints one) and stored in NVS; see src/provision.h.

// ─────────────────────────────────────────────────────────────────────────────
// 3. Loop timing.
// ─────────────────────────────────────────────────────────────────────────────
// POLL_INTERVAL_MS below is only the BOOT default —
// once GET /gateway-config is reachable, the admin-set values (portal → Gateway
// config) take over and persist to NVS, so a portal-side change reaches every
// gateway on its next GATEWAY_CONFIG_REFRESH_MS refresh without a re-flash.
#define POLL_INTERVAL_MS 15000     // scan + /jobs poll cycle (claims + heartbeat) over WiFi
#define BLE_SCAN_SECONDS 8         // active-scan duration per cycle; long enough to hear every lock in range
                                     // so range changes show up fast without touching the
                                     // locks themselves (decoupled from the /jobs poll above)
#define WIFI_REFRESH_MS 300000       // re-fetch GET /wifi this often (5 min)
#define GATEWAY_CONFIG_REFRESH_MS 300000  // re-fetch GET /gateway-config this often (5 min)
#define OTA_CHECK_MS 21600000UL      // check GET /firmware for a newer image this often (~6 h)
// FW_VERSION MUST match the `version` you publish to the firmware catalog for this
// board: the OTA check compares them, so a mismatch (image built as X, published as
// Y) would make the gateway re-flash the same image on every check. ./deploy.sh bumps
// this value and publishes the built image together, so the two can't drift.
#define FW_VERSION "gw-1.0.0"        // reported to the fleet UI as `fw`; also the OTA version

// NTP — the gateway has no battery-backed RTC, so it syncs its clock from these
// servers at boot and once a day after (the lock embeds this time in unlock ops).
// Optional: the firmware falls back to these same defaults if you omit them.
#define NTP_SERVER_1 "pool.ntp.org"
#define NTP_SERVER_2 "time.google.com"
#define TIME_SYNC_INTERVAL_MS 86400000UL  // re-sync once a day

// Period passcodes carry an absolute UTC validity window (validFrom/validTo). The
// lock stores wall-clock with no timezone. Jobs supply the site's DST-aware offset;
// LOCK_TZ_OFFSET_MINUTES is only a fallback for older backends (Brisbane = 600).
// Flashed defaults for the per-device settings the portal can override (Edit
// gateway → Network). STATIC_IP "" = DHCP. STATIC_AFTER_FIRST_IP: DHCP on the first
// join of a network, then keep the leased address as static from then on.
// C6 defaults to b/g/n compatibility. Enable only for a validated Wi-Fi 6 AP.
#define WIFI_ENABLE_11AX false
#define STATIC_IP ""
#define STATIC_AFTER_FIRST_IP false
// Antenna RF switch (boards that have one, e.g. XIAO ESP32-C6: enable GPIO3,
// select GPIO14, HIGH = external). ANTENNA_SEL_PIN -1 = no switch, setting ignored.
// Default external: the C6 XIAO ships with a u.FL antenna and the PCB trace is weak.
#define ANTENNA_SEL_PIN -1
#define ANTENNA_EN_PIN -1
#define ANTENNA_EXTERNAL true
// LEDs to hold dark (power saving). STATUS_LED_PINS: plain GPIO LEDs driven to
// STATUS_LED_OFF_LEVEL (WROOM devkit blue: {2} / LOW; XIAO C6 user LED: {15} / HIGH).
// STATUS_RGB_PIN: data pin of an onboard WS2812 (-1 = none; C3/C6 devkits: 8).
// The red power LED is hardwired to 3V3 — only desoldering turns it off.
#define STATUS_LED_PINS {2}
#define STATUS_LED_OFF_LEVEL LOW
#define STATUS_RGB_PIN -1

#define LOCK_TZ_OFFSET_MINUTES 600

// ─────────────────────────────────────────────────────────────────────────────
// 4. Optional bench fallback, keyed by BLE MAC. Leave empty for fleet builds.
//    Production jobs carry lock credentials over HTTPS. Anything placed in this
//    table will also be present in every copy of the compiled firmware.
// ─────────────────────────────────────────────────────────────────────────────
struct LockCred {
  const char* mac;        // BLE MAC, e.g. "AA:BB:CC:DD:EE:FF" (any case/separators ok)
  const char* aesKeyHex;  // LockData.aesKey — 32 hex chars / 16 bytes
  uint32_t adminPs;       // LockData.adminPs
  uint32_t unlockKey;     // LockData.unlockKey
  // version — standard V3 values unless your stored record differs.
  uint8_t protocolType;   // typically 5
  uint8_t subVersion;     // typically 3
  uint8_t scene;          // typically 1
  uint16_t groupId;       // typically 1
  uint16_t orgId;         // typically 1
};
static const LockCred LOCK_CREDS[] = {
    // {"AA:BB:CC:DD:EE:FF", "00000000000000000000000000000000", 0u, 0u, 5, 3, 1, 1, 1},
};
