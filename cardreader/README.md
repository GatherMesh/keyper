# Card reader

ESP32 + PN532 RFID card scanner. Reports each tapped card's UID over BLE (as a
keyboard, or a notify characteristic), WiFi (WebSocket + webhook) or serial. The
3D-printable case is in [`hardware/`](hardware/) (OpenSCAD; `-v3` is the current
revision with rounded corners, debossed tap icon and snap-fit lid).

## Build & flash

Two boards share one source tree — classic ESP32-WROOM (`cardreader-wroom`) and
ESP32-C6 / XIAO C6 (`cardreader-c6`). PN532 wiring: I2C on GPIO 18 (SDA) and
GPIO 20 (SCL), DIP switches SW1 ON / SW2 OFF.

```bash
./flash.sh [--erase] wroom|c6 [port]   # build, upload over serial, open the monitor
```

`--erase` wipes NVS (saved WiFi, name, webhook URL, mode). A plain upload keeps it.
The firmware version is `FW_VERSION` in `include/config.h`; `info` prints it.

## Publish (Settings → flash over USB)

```bash
./deploy.sh
```

Bumps `FW_VERSION`, builds the selected board(s), uploads the images to private
Cloud Storage and writes a `firmware/<board>__<version>` catalog doc tagged
`product: cardreader`. The admin app's **Settings → Flash a device over USB** card
then lists the version under **Device: Card reader**, and flashes it from the
browser over Web Serial — keeping NVS unless "Erase everything" is ticked. Card
readers have no OTA; USB is the only rollout path. Same script as
[`gateway/deploy.sh`](../gateway/deploy.sh) (symlink), see there for prereqs.

# Protocol

Four transports, same payload: card UID as ASCII hex, e.g. `04:A2:5F:1B`.

**Radio policy** — `mode` picks the radio at boot (default **`keyboard`**):

| `mode` | Behaviour |
|---|---|
| `keyboard` | BLE HID keyboard: pair it like any Bluetooth keyboard, each scan is typed as `<uid>⏎` into the focused field. The BLE config service below is also present on the same connection. |
| `ble` | BLE config service only (card notify + config characteristics). |
| `wifi` | Tries WiFi for 10s with the saved credentials, then WebSocket + webhook (BLE off). No SSID or connect failure → falls back to `ble`. |

Serial always works. Config changes reboot the device, re-running this selection —
so `mode=wifi` sent over BLE lands the device on WiFi, and `mode=keyboard` sent
over the WebSocket lands it back as a keyboard.

## Bluetooth keyboard (default mode)

Pair from the OS Bluetooth settings (iOS, Android, macOS, Windows). Appears as
a keyboard named after the device name. Each scan types the UID in uppercase hex
with colons, then Enter — point a text field / spreadsheet cell / web form at it.
Bonding is required by the HID host; the config characteristics need no encryption.
UID typing takes ~200ms; scans are debounced at 2s anyway.

## BLE

Advertises as the configured device name (default **`CardScanner-XXXX`**, XXXX = last 4 hex digits of the MAC, e.g. `CardScanner-A1FB`), in
both `keyboard` and `ble` modes. Service `9a8f0001-72d6-4f4c-9c8e-2a1b3c4d5e6f`,
characteristics share the base UUID:

| Short | Characteristic | Props | Value |
|---|---|---|---|
| `0002` | Card | READ, NOTIFY | last/next scanned UID |
| `0003` | WiFi SSID | WRITE | plain text |
| `0004` | WiFi password | WRITE | plain text |
| `0005` | Device name | READ, WRITE | plain text |
| `0006` | Webhook URL | READ, WRITE | http(s) URL, empty = disabled |
| `0007` | Mode | READ, WRITE | `keyboard` / `wifi` / `ble` |

Config writes persist to flash immediately; the device reboots ~2s after the
**last** write to apply (write SSID then password back-to-back and it applies both).
Device name is also the BLE advertising name and mDNS hostname.

In `keyboard` mode this service sits next to the HID service on the same server, so
the phone that has the scanner paired as a keyboard can also open it from an app
(Capacitor `BleClient.connect` on the same device id) and write config. Web Bluetooth
works too — Chrome hides the HID service itself but still exposes this one; request
the device with `optionalServices: [SERVICE]`. Serial config is unchanged.

## Serial (115200 baud) / Web Serial

Line-based. Device → host: `CARD <uid>` per scan; `# ...` lines are informational.
Host → device commands (newline-terminated):

- `info` — print name, mode, ssid, wifi state, IP, hostname, webhook url
- `scan` — discover scanners on the network (see Discovery)
- `name=X` / `ssid=X` / `pass=X` / `url=X` / `mode=keyboard|wifi|ble` — save + reboot (~2s after last command); replies `OK <key>`

On the ESP32-C6 devkit, serial is the USB-C port (USB-Serial-JTAG); on the classic
ESP32 devkit it's the UART bridge. Build with `pio run -e cardreader-c6` or
`-e cardreader-wroom`. The PN532 is on GPIO 18 (SDA) and GPIO 20 (SCL), the XIAO ESP32C6 D10/D9 pads.

## WebSocket (WiFi)

When `mode=wifi`, WiFi is configured and connects, a WebSocket server runs on port **81** and
broadcasts the UID as a text frame per scan. Advertised via mDNS: hostname is the
device name lowercased/sanitized, service `_ws._tcp`. Default:

    ws://cardscanner-a1fb.local:81

Works in every browser incl. iOS Safari. (Browsers can't browse mDNS service
listings — they resolve the `.local` hostname; use `dns-sd -B _ws._tcp` to discover.)
No WiFi credentials or connect failure → falls back to `ble` mode; serial still works; configure over either.

Any serial command (`info`, `scan`, `name=X`, `ssid=X`, `pass=X`, `url=X`) can also
be sent as a WebSocket text frame; the reply comes back as one text frame. So config
works over WiFi too — `scan` returns `SCANNER <hostname> <ip>:<port>` lines (first
entry is the device itself, `(self)`), and config writes reply `OK <key>` then reboot.
Frames that aren't command replies (no `SCANNER`/`#`/`OK ` prefix) are card UIDs.

## Webhook

When a `url` is configured and WiFi is up, each scan also fires `POST <url>`
with `Content-Type: application/json`:

```json
{"mac":"A0:B7:65:12:34:56","name":"CardScanner-A1FB","ts":1724761234,"card":"04:A2:5F:1B"}
```

`mac` is the WiFi MAC (stable device id), `ts` is UTC epoch seconds via NTP
(may be 0/1970-era for scans in the first seconds after boot, before first sync).
HTTPS is accepted without certificate validation. Result code is echoed on serial.

## Discovery

Every scanner advertises `_ws._tcp` on mDNS and can itself query that service:
`scan` over serial or WebSocket returns all scanners it can see. The demo's
"Discover scanners" button uses a connected scanner's view when it has one,
else tries the default `.local` name, else sweeps a /24 for port 81.

## Demo

[demo.html](demo.html) — open the file in Chrome/Edge on macOS: connect over BLE,
Web Serial, and/or WebSocket, see scans from each in one log, set name/SSID/password/mode
over BLE or serial. In keyboard mode, a scan also just types into whatever is focused. (WebSocket section works in any browser.)

## Capacitor client (@capacitor-community/bluetooth-le)

```ts
import { BleClient } from '@capacitor-community/bluetooth-le';

const SERVICE = '9a8f0001-72d6-4f4c-9c8e-2a1b3c4d5e6f';
const CARD_CHAR = '9a8f0002-72d6-4f4c-9c8e-2a1b3c4d5e6f';

await BleClient.initialize();
const device = await BleClient.requestDevice({ services: [SERVICE] });
await BleClient.connect(device.deviceId);
await BleClient.startNotifications(device.deviceId, SERVICE, CARD_CHAR, (value) => {
  const uid = new TextDecoder().decode(value.buffer);
  console.log('Card scanned:', uid);
});
```
