#!/usr/bin/env bash
# Dev flash — build & flash the Keyper gateway firmware onto a LOCALLY connected
# ESP32 over serial (the bench / first-flash path). To publish a new firmware
# version to the fleet backend for OTA instead, use ./deploy.sh.
#
# Prompts for the gateway's board env and its GATEWAY_ID (so each physical
# device gets a unique id baked into include/config.h before flashing), then
# runs `pio run -t upload` and offers to open the serial monitor.
# Usage: ./dev.sh            (PORT=/dev/cu.xxx ./dev.sh to override the port)
set -eo pipefail
cd "$(dirname "$0")"

CONFIG_H="include/config.h"

if ! command -v pio >/dev/null 2>&1; then
  echo "error: platformio (pio) not found on PATH. Install it: pip install platformio" >&2
  exit 1
fi

if [[ ! -f "$CONFIG_H" ]]; then
  echo "error: $CONFIG_H not found." >&2
  echo "       cp include/config.example.h include/config.h, fill in WiFi/API/lock creds, then re-run." >&2
  exit 1
fi

current_id="$(grep -oE '#define GATEWAY_ID "[^"]*"' "$CONFIG_H" | sed -E 's/.*"(.*)"/\1/' || true)"

echo "Board environment:"
echo "  1) esp32-wroom (classic Xtensa, default)"
echo "  2) esp32-c6    (RISC-V, WiFi 6)"
read -rp "Select [1]: " env_choice
case "${env_choice:-1}" in
  2) PIO_ENV="esp32-c6" ;;
  *) PIO_ENV="esp32-wroom" ;;
esac

# Identity defaults to the device's WiFi MAC (gw-<mac>) — leave this blank for fleet
# devices so one OTA image serves them all. Only set an override for a bench/one-off.
if [[ -n "$current_id" ]]; then
  echo "Current GATEWAY_ID override: \"$current_id\""
  read -rp "Gateway id [Enter=keep, '-'=clear to WiFi MAC, or type a new id]: " gateway_id
  if [[ "$gateway_id" == "-" ]]; then
    gateway_id=""
  else
    gateway_id="${gateway_id:-$current_id}"
  fi
else
  read -rp "Gateway id override (blank = use WiFi MAC): " gateway_id
fi

if [[ "$gateway_id" != "$current_id" ]]; then
  echo "Setting GATEWAY_ID to \"$gateway_id\" in $CONFIG_H"
  sed -i.bak -E "s/#define GATEWAY_ID \"[^\"]*\"/#define GATEWAY_ID \"$gateway_id\"/" "$CONFIG_H"
  rm -f "$CONFIG_H.bak"
fi
if [[ -z "$gateway_id" ]]; then
  echo "GATEWAY_ID empty — this device identifies by its WiFi MAC (gw-<mac>)."
fi

# Serial port — first USB-serial device found, unless PORT=/dev/cu.xxx is given.
# (`pio run -t upload` auto-detect picks junk like Bluetooth-Incoming-Port on macOS.)
UPLOAD_PORT="${PORT:-$(ls /dev/cu.usbserial* /dev/cu.usbmodem* /dev/cu.wchusbserial* /dev/cu.SLAB* /dev/ttyUSB* /dev/ttyACM* 2>/dev/null | head -1 || true)}"
[[ -n "$UPLOAD_PORT" ]] || echo "no USB-serial device found — falling back to pio auto-detect"

PORT_ARGS=()
if [[ -n "${UPLOAD_PORT:-}" ]]; then
  PORT_ARGS=(--upload-port "$UPLOAD_PORT")
fi

echo
echo "Building & flashing env=$PIO_ENV, GATEWAY_ID=$gateway_id${UPLOAD_PORT:+, port=$UPLOAD_PORT} ..."
pio run -e "$PIO_ENV" -t upload "${PORT_ARGS[@]}"

read -rp "Open serial monitor now? [y/N]: " open_monitor
if [[ "${open_monitor:-N}" =~ ^[Yy]$ ]]; then
  if [[ -n "${UPLOAD_PORT:-}" ]]; then
    pio device monitor -b 115200 -p "$UPLOAD_PORT"
  else
    pio device monitor -b 115200
  fi
fi
