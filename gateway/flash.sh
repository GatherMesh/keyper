#!/usr/bin/env bash
# Flash a locally connected ESP32 over serial, then open the monitor.
#   ./flash.sh [--erase] [--ssid <ssid> [--pass <password>]] wroom|c3|c6 [/dev/cu.usbserial-XXXX]
# --erase wipes the whole chip first (NVS: provisioned WiFi, name, api key,
# persisted /wifi list, gateway id). A plain upload only rewrites the app
# partition, so NVS survives reflashing.
# --ssid/--pass bake a WiFi network into the image; on first boot with no
# provisioned networks the firmware seeds it into NVS, so the captive portal's
# WiFi step is skipped (the portal still opens if no API key is provisioned).
# Port defaults to the first USB-serial device found. For the interactive
# version (GATEWAY_ID override, port menu) use ./dev.sh.
set -eo pipefail
cd "$(dirname "$0")"

ERASE="" SSID="" PASS=""
while [[ "${1:-}" == --* ]]; do
  case "$1" in
    --erase) ERASE=1; shift ;;
    --ssid)  SSID="${2:?--ssid needs a value}"; shift 2 ;;
    --pass)  PASS="${2:?--pass needs a value}"; shift 2 ;;
    *) echo "usage: $0 [--erase] [--ssid <ssid> [--pass <password>]] wroom|c3|c6 [port]" >&2; exit 1 ;;
  esac
done
case "${1:-}" in
  wroom|c3|c6) ENV="esp32-$1" ;;
  *) echo "usage: $0 [--erase] [--ssid <ssid> [--pass <password>]] wroom|c3|c6 [port]" >&2; exit 1 ;;
esac
if [[ -n "$SSID" ]]; then
  # PLATFORMIO_BUILD_FLAGS is shlex-parsed, so the single quotes survive to keep
  # the C string quotes intact. SSIDs/passwords containing ' are not supported.
  export PLATFORMIO_BUILD_FLAGS="${PLATFORMIO_BUILD_FLAGS:-} -D FLASH_WIFI_SSID='\"$SSID\"' -D FLASH_WIFI_PASS='\"$PASS\"'"
fi

PORT="${2:-$(ls /dev/cu.usbserial* /dev/cu.usbmodem* /dev/cu.wchusbserial* /dev/cu.SLAB* /dev/ttyUSB* /dev/ttyACM* 2>/dev/null | head -1 || true)}"
[[ -n "$PORT" ]] || { echo "error: no USB-serial port found; pass one as \$2" >&2; exit 1; }
[[ -f include/config.h ]] || { echo "error: include/config.h missing (cp include/config.example.h include/config.h)" >&2; exit 1; }

if [[ -n "$ERASE" ]]; then
  echo "Erasing flash on $PORT ..."
  pio run -e "$ENV" -t erase --upload-port "$PORT"
fi
echo "Flashing $ENV on $PORT ..."
pio run -e "$ENV" -t upload --upload-port "$PORT"
exec pio device monitor -e "$ENV" -p "$PORT"
