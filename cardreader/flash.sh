#!/usr/bin/env bash
# Flash a locally connected card reader over serial, then open the monitor.
#   ./flash.sh [--erase] wroom|c6 [/dev/cu.usbserial-XXXX]
# --erase wipes the whole chip first (NVS: saved WiFi, name, webhook URL, mode).
# A plain upload only rewrites the app partition, so NVS survives reflashing.
# Port defaults to the first USB-serial device found.
set -eo pipefail
cd "$(dirname "$0")"

usage() { echo "usage: $0 [--erase] wroom|c6 [port]" >&2; exit 1; }

ERASE=""
while [[ "${1:-}" == --* ]]; do
  case "$1" in
    --erase) ERASE=1; shift ;;
    *) usage ;;
  esac
done
case "${1:-}" in
  wroom|c6) ENV="cardreader-$1" ;;
  *) usage ;;
esac

PORT="${2:-$(ls /dev/cu.usbserial* /dev/cu.usbmodem* /dev/cu.wchusbserial* /dev/cu.SLAB* /dev/ttyUSB* /dev/ttyACM* 2>/dev/null | head -1 || true)}"
[[ -n "$PORT" ]] || { echo "error: no USB-serial port found; pass one as \$2" >&2; exit 1; }

if [[ -n "$ERASE" ]]; then
  echo "Erasing flash on $PORT ..."
  pio run -e "$ENV" -t erase --upload-port "$PORT"
fi
echo "Flashing $ENV on $PORT ..."
pio run -e "$ENV" -t upload --upload-port "$PORT"
exec pio device monitor -e "$ENV" -p "$PORT"
