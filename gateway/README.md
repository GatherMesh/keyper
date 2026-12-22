# Keyper access-control gateway (fleet mode)

## Local configuration

Copy `include/config.example.h` to `include/config.h` and configure your
trusted API endpoint. The example URL is intentionally unusable. To publish
firmware, export `FIREBASE_PROJECT` for your own project.

Adoption is disabled without a pairing key. For authorised builds, supply
`KEYPER_PAIRING_BYTES` as 16 comma-separated byte values in the ignored
`include/pairing.local.h` header. Keep that header and the resulting firmware
private. Operations on enrolled locks use their individual credentials.

An ESP32 **fleet gateway** for the Keyper control plane. It surveys nearby TTLocks
over BLE, fetches a batch of work from the backend HTTPS API, applies it to each
lock (add / remove keyboard PIN codes and IC cards), and reports the results. It
is a stateless executor — the active server holds all desired and actual lock state.

The BLE + protocol layer (`src/ttlock/`) is the same hardware-verified C++ port of
`ttlock-core` used by the serial build (AES-128-CBC with IV=key, CRC8/MAXIM, the
protocol≥5 frame, and the `CHECK_ADMIN → CHECK_RANDOM → MANAGE_KEYBOARD_PASSWORD`
admin flow). Only the **driver** changed: serial console → control-plane polling.

## Switching servers without reflashing

Each gateway has two slots. **Firebase** uses the compiled `GATEWAY_API_BASE`
and the existing portal key. **Standalone** stores one HTTPS API base, its own
key and an optional PEM CA certificate together in NVS. An existing device
starts on Firebase after its first profile-capable firmware update. Changing
servers restarts the gateway without installing another image.

### First deployment

1. Deploy the updated Firebase `api`, `setGatewayServer` callable and
   `gatewayLogPrune` scheduled function, plus the updated admin UI. Keep the
   server-only `orgs/{orgId}/serverTransfers` collection covered by the
   default deny rule. The existing MQTT wake trigger can expedite delivery.
2. Publish a uniquely versioned firmware build for the board and install it
   through the existing OTA workflow. Keep the same Firebase API base and
   leave bench-only `LOCK_CREDS` empty. Wait for a successful jobs poll.
3. Use a test gateway on direct WiFi with its own Firebase key. Unpair any
   mesh devices first. Use a separate, revocable credential for the target.
   Only use trusted destinations. The active backend supplies jobs, WiFi
   configuration and OTA images. Both profiles share device network settings.

### Test, switch and return

1. In **Gateways → select gateway → Server connection → Add standalone server**,
   select the Firebase key installed on the device. Enter the complete API
   base, e.g. `https://bench.example.org:8443/api`, and the destination key.
   For a private CA, paste its PEM certificate (up to 3072 characters).
   Otherwise the device uses its built-in public roots. The certificate must
   cover the hostname and the gateway needs working DNS and time sync.
2. Select **Test and save**. Firebase temporarily stages the destination
   credential in a server-only document. The gateway retrieves it once over
   HTTPS using the specified source key. Anyone holding that same source
   key could impersonate the gateway, so use a distinct key per device.
   Delivery expires after five minutes. Successful pickup deletes the
   document immediately. The hourly cleanup deletes expired leftovers.
3. Wait for **Connection verified** and check the saved address. Choose
   **Switch server** and confirm. The gateway finishes current jobs, checks
   the target again, saves the selection and restarts. An unsent report,
   active mesh link, unconfirmed OTA image, failed probe or failed save
   blocks the switch. Retry after resolving the issue.
4. Confirm a real heartbeat on the destination. The previous dashboard will
   go offline for this device. It can only show the last reported status.
   A later outage never silently transfers lock authority back to Firebase.
5. To return, send `"switch_firebase"` in the standalone server's
   `gatewayOps` array. On direct WiFi you can also **hold BOOT for 2–4
   seconds and release before 5 seconds**. The gateway checks Firebase with
   the original key before returning. A 5-second hold wipes both profiles.

A switch moves the gateway only. It does not migrate lock secrets, credentials
or jobs. Ensure only one backend manages each physical lock. For a first test,
use a dedicated gateway with no production work.

### Bench server and wire contract

Run the included HTTPS test target on a trusted machine reachable by the
gateway. It accepts a single device, returns no jobs and offers no firmware.
Set `TEST_GATEWAY_KEY` in the environment to a dedicated test credential.
Use the machine's LAN address for `HOST` and supply the matching server
certificate chain and private key paths.

```sh
HOST=192.168.1.20 PORT=8443 GATEWAY_ID=gw-aabbccddeeff \
  TLS_CERT=/path/to/server-chain.pem TLS_KEY=/path/to/server-key.pem \
  node gateway/tests/profile_server.mjs
```

Enter `https://<certificate-hostname>:8443/api` as the destination.
After **Standalone heartbeat received** appears, type `return` and press
Enter in that terminal to request a return on the next poll.

A compatible server must authenticate both probes with the usual bearer
key and `X-Gateway-Id`. Both carry `X-Keyper-Probe: 1`. The first is
`GET /gateway-config` and must return HTTP 200 with `serverProfiles: 1` and
a positive integer `pollIntervalMs`. Only then will the device send
`POST /jobs` with `{"profileProbe":true,"sightings":[]}`. Return HTTP 200
with `{"profileProbe":true,"gatewayId":"<same id>","jobs":[]}` without
updating liveness, claiming work or consuming queued operations. Regular
polls use the existing API and add `gateway.serverProfile` and
`gateway.standaloneBase`. MQTT remains optional. Standalone MQTT uses
the plain gateway ID as username, TLS port 443 and ALPN `mqtt`. The active
profile's trust configuration applies to API, MQTT and OTA.

## ESP-NOW relay testing

Deploy the API, MQTT wake triggers and admin portal together. Update the
**Mesh + WiFi** relays first and then the satellite. Use USB for a satellite
already in **Mesh only** mode. Single-relay pairings still work during the
upgrade. All devices need a separate revocable API key in the same org.

1. For failover testing use two WiFi relays and one satellite. Start new
   devices on WiFi. In **Gateways → Edit gateway**, select **Mesh + WiFi**
   on each relay. Enable MQTT on each and wait for their channel reports.
2. Edit the satellite, select **Mesh only**, choose a preferred WiFi relay
   and check up to two backups. Each pairing takes one of the relay's four
   satellite slots. Changing this list requires saved WiFi on the satellite.
   It restarts to retrieve the new link keys over direct HTTPS. Give each
   relay a poll cycle to fetch its own peer list.
3. In **Gateways → Graph**, check the solid active ESP-NOW path and dashed
   backup paths. Hover over a gateway for channels and signal readings.
   Backup readings come from local probes, one backup every 15 seconds,
   and appear on the next heartbeat. They indicate radio reachability.
   Read a test lock's battery through the satellite and check job ownership.
4. Power off the active relay. Look for `[mesh] switched to` on the satellite.
   Confirm the active path moves on the next successful job poll. Repeat
   the battery read and check MQTT wake forwarding through the new relay.
   Restore the original and wait for a backup reading. Disconnect the current
   relay to verify recovery through the original. Check heap minima and
   largest free blocks during repeated switches, BLE work and channel changes.
5. With every relay off, the satellite stays in mesh mode and keeps looking
   for a route. To unpair, choose **WiFi only** while a relay is online and
   wait for a direct heartbeat before disabling, deleting or resetting it.
   If all relays are lost, change the setting first, then hold BOOT on the
   satellite for 2 seconds and release **before 5 seconds** to remove the
   local pairing and restart with saved WiFi. A 5-second hold factory-resets it.

Each route is one ESP-NOW hop. The satellite starts with the preferred relay
and sticks to a working route until failure or restart. During idle time and
BLE discovery, a multi-relay satellite checks its active relay once a second.
After a miss it retries twice at 400 ms intervals before trying the backups.
If all routes are down, it backs off to four seconds between checks. Requests
can switch sooner if the handshake fails. The published gw-1.1.30 build uses
two missed probes four seconds apart.
The satellite tries known channels before sweeping for a moved AP. After
sending a request, it never automatically repeats that exchange on another
relay. Transport and upstream errors rotate the route for subsequent work.
BLE sessions and responses already in flight can delay recovery.

The backend directs MQTT wake hints to the paired relay that forwarded the
last successful job poll. Switching prompts a fresh job check to cover missed
notifications. Regular polling continues even without MQTT. The relay
continues serving requests during its own BLE scan.

WiFi list refresh, a direct MQTT connection and OTA require direct WiFi.
The relay is trusted with job contents, including lock credentials. It uses its own API
key and the configured satellite identity for a fixed set of endpoints.
The satellite's API key and WiFi passwords never cross ESP-NOW. Store link
secrets only in the backend's private org meshLinks collection and device NVS.
Each relay and its satellites share an ESP-NOW primary key. Each relay–satellite pair
has its own link encryption key and frame authentication key. The initial gw-1.1.26
pairing lacks the shared primary key. Update the relay first, then use USB to
update the satellite. It uses saved WiFi once to fetch the new pairing.
Use trusted hardware and protect NVS as for the existing API key.

The transport uses encrypted unicast, authenticated frames, a fresh challenge
per request, per-fragment acknowledgements and a 16 KiB limit in each direction.
Wake frames carry no job data. A paired satellite checks the frame MAC and
accepts increasing timestamps within ten seconds of its relay-synced clock.
Look for `[mesh] wake ->` on the relay and `[api] wake /jobs (mqtt=0)` on
the satellite. Confirm the attempt belongs to the satellite before timing it.
The relay handles one exchange at a time between its own jobs. BLE sessions,
reconnects and channel changes can delay delivery. Oversized transfers fail,
and a lost response after a successful claim may require lease expiry. Avoid
large list operations during initial tests. The C6 build disables C++ exceptions
to save flash while retaining the TLS root bundle and dual OTA partitions.

Run the following from the repository root for local checks.

```sh
python3 gateway/tests/mesh_check.py
python3 gateway/tests/mesh_failover_check.py
python3 gateway/tests/mqtt_wake_check.py
node scripts/check-mesh-graph.mjs
(cd functions && node_modules/.bin/tsc)
firebase emulators:exec --project demo-keyper --only firestore 'node functions/mesh-check.mjs && node functions/mqtt-check.mjs'
pio run -d gateway
```

## Optional MQTT wake-ups

See [AWS IoT setup and rollout](../aws/README.md) to enable MQTT per gateway
with its existing API key. A notification interrupts discovery for an immediate
job check. Periodic polling continues and remains the default on older firmware.
On an MQTT-connected C6 the gateway can reuse one verified HTTPS connection to
the API for up to 75 seconds of idle time, covering a normal poll and discovery
cycle. It sends no extra keepalive requests.
Time the first `[api] wake`, the claim, the BLE link and discovery, and the
lock acknowledgement separately. A slow BLE connection or a polling fallback
can still take several seconds even when the gateway receives a wake promptly.

## The loop

```
   ┌─ every POLL_INTERVAL_MS ───────────────────────────────────────────┐
   │  1. BLE scan (BLE_SCAN_SECONDS)  ───────►  sightings [{mac, rssi}]  │
   │  2. POST /jobs  (sightings + WiFi telemetry)                        │
   │        ◄───────  claimed jobs [{lockId, mac, ops}]                  │
   │  3. for each job:                                                   │
   │        open lock over BLE  →  apply each op  →  POST /jobs/report   │
   │        (POST /jobs/renew keeps the lease alive on long batches)     │
   │  4. occasionally GET /wifi  →  learn extra uplinks                  │
   │  5. every LOG_UPLOAD_MS (30s): POST /gateway-logs  →  the portal    │
   └────────────────────────────────────────────────────────────────────┘
```

Auth on every API call: `Authorization: Bearer <key>` + `X-Gateway-Id: <id>`.

## Logging

Gateway diagnostics go to USB serial **and** into a 64-line RAM ring
buffer (`src/gwlog.{h,cpp}`), including the ESP-IDF/NimBLE error lines (`status=574`,
`rc=7`) that explain most BLE failures. Every 30s the buffer is POSTed to
`/gateway-logs` and lands as one document under `gateways/{id}/logs`; the portal
renders it under each gateway's page → **Logging** (newest at the bottom, with a
Download button). A failed upload puts the lines back on the buffer, so a flaky
uplink delays the log rather than losing it, and the backend prunes batches older
than `CONFIG.LOG_RETENTION` hourly.

Keep secrets out of both serial and `gw::Log`. BLE tracing defaults to off.
When enabled, it records command, response status and CRC metadata only.
Older images can print decrypted payloads and PINs. Keep tracing disabled on
those devices and deploy the API log filter before rolling out firmware. It
drops known sensitive legacy lines on ingestion. Existing logs, downloads and
serial captures remain sensitive until removed or expired.

## Hardware

Works unmodified on both (same source, different build target):

- **ESP32-WROOM** (classic, Xtensa) — `pio run -e esp32-wroom`
- **ESP32-C6** (RISC-V, WiFi 6) — `pio run -e esp32-c6`

`pio run` with no `-e` builds both.

BLE uses **NimBLE** (BLE-only host); AES uses **mbedTLS** (built in). The WiFi
uplink uses the ESP32 `WiFi` + `HTTPClient` stack; JSON via `ArduinoJson`.

## One-time setup

1. Install [PlatformIO](https://platformio.org/) (`pip install platformio` or the
   VS Code extension).
2. Copy the config template and fill it in:
   ```sh
   cp include/config.example.h include/config.h
   $EDITOR include/config.h
   ```
   `config.h` is gitignored. WiFi and the API key are **not** in it — both are
   entered on the captive setup portal (`keyper-gw-xxxx`) the gateway opens on
   first boot, and live in NVS. It holds:
   - **API** — `GATEWAY_API_BASE` and `GATEWAY_ID` (leave blank
     to identify by the device's WiFi MAC — see the OTA section).
   - **Timing** — poll interval, scan duration, `LOCK_TZ_OFFSET_MINUTES` (used to
     convert a passcode's absolute validity window into the lock's wall clock).
   - **`LOCK_CREDS`** is an optional bench fallback. Leave it empty in fleet builds.
     The API sends lock admin credentials with each claimed job over HTTPS.

### Factory reset

Wipes NVS (WiFi, name, API key, settings) and reboots into the setup portal; the
firmware image stays. Two ways:

- **Portal** — gateway page → *Factory reset gateway* (queued like a reboot,
  picked up on the next poll).
- **On the device** — hold **BOOT** while it's running: the status LED blinks,
  goes solid at 5s, then release (the wipe fires on release; BOOT is a strapping
  pin, so don't touch RESET). A 2–4 second hold can leave a mesh or return to Firebase. Works in setup
  mode too. Needs `STATUS_LED_PINS` set for the board (XIAO C6: `{15}` / `HIGH`).
- No button? `./flash.sh --erase` over serial.

A **rejected Firebase API key** (three 401s in a row from any endpoint — revoked, wrong
tenant) is handled on its own: the gateway drops both server credentials, keeps its WiFi, and
reboots into the setup portal. Paste a fresh key there; the SSID can stay blank.
Standalone 401s leave Firebase credentials intact and do not trigger a switch.

### Finding a lock's MAC

The control plane resolves sightings by MAC, so each lock's `mac` field in
Firestore **and** its `LOCK_CREDS` row here must be the real advertised BLE MAC.
Flash with `LOCK_CREDS` as-is and watch the serial log: every nearby TTLock is
printed with its MAC during the scan. Put that value in both places.

> The iOS app only ever sees a CoreBluetooth UUID (not a real MAC), so the old
> serial build left the MAC empty and discovered by service UUID. A gateway can't
> — it must match sightings by MAC. On the ESP32 the real MAC *is* visible, so use
> it.

## Build & flash

### Site timezone and daylight saving (gw-1.1.18+)

Settings → Organisation → Site timezone controls all locks in that organisation.
Each job carries the site's current UTC offset, calculated from its IANA timezone
when the job is claimed. The daily battery sync also writes the lock clock; failed
clock writes fail the job so they can be retried. Queued work picked up after an
outage uses the offset at pickup, not the offset when the work was queued.
Timed credential endpoints carry their own offsets for dates across DST changes.
Older backends fall back to `LOCK_TZ_OFFSET_MINUTES`; older gateway firmware must
be upgraded to use site timezones. Passage windows themselves are unchanged.

The daily sweep starts from 03:00 site time on an hourly tick. It catches up after
a skipped spring hour and runs once per local date. Locks retain their old clock
until successfully reached. Historical access records spanning a DST change
still use the offset at collection; repeated-hour records are ambiguous.


```sh
pio run -e esp32-wroom -t upload     # or esp32-c6
pio device monitor -b 115200
```

The console is now **read-only telemetry** (scan results, claimed jobs, op
outcomes) — there are no interactive commands; the backend drives everything.

## OTA updates

Gateways update themselves over WiFi — no need to visit each device after the
first flash. A gateway does **not** auto-jump to "the latest": the admin pins each
one to a specific version from the fleet UI, and it converges to that — an upgrade,
or a **rollback** if you pin an older version. Two pieces of state:

- **Catalog** — a `firmware` collection, one doc per published image
  (`firmware/<board>__<version>`). It backs the version dropdown and tells the
  backend where each image lives in Storage.
- **Pin** — `gateways/{id}.fwTarget`, the version the admin selected for that
  gateway. Unpinned ⇒ nothing is pushed; it stays on whatever it runs.

```
   gateway                                backend                    Cloud Storage
   ───────                                ───────                    ─────────────
   GET /firmware?board=&version=    ──►   read gateways/{id}.fwTarget
                                          + firmware/<board>__<target>
                                    ◄──   { update, version, md5, size }
   (if update)
   GET /firmware/binary?board=&version=►  stream the object ◄──────  firmware/<board>/<ver>.bin
   Update.writeStream → verify md5 → reboot into the pinned image
```

Every gateway checks once at boot, every `OTA_CHECK_MS` (~6 h), and within one
`/gateway-config` refresh (≤5 min) of being pinned to something other than what it
runs. The image is written to the **idle** OTA slot and MD5-verified before the
reboot switches to it, so a failed or corrupt download leaves the running firmware
untouched. It also reports its build target (`FW_BOARD`) in telemetry, so the UI
only offers versions for that board.

### Flashing over USB from the browser

Settings → *Flash a device over USB* (Device: Gateway) in the admin portal flashes a published
version onto a plugged-in gateway with Espressif's esptool running in the browser
(Web Serial — Chrome/Edge on a desktop). It writes the **factory image**
(`firmware.factory.bin`: bootloader + partition table + app, which `deploy.sh`
uploads alongside the OTA `.bin` as `factoryObject`) but skips the NVS partition, so
the device keeps its WiFi, name and API key. This is the non-technical path for a
new board or one that won't boot — and the only path when the partition table
changes, which OTA can't apply. `./dev.sh` remains the developer equivalent.

### A bad image rolls itself back

The download can't brick a gateway; an image that flashes fine but doesn't *work*
could. So a freshly flashed image boots **unconfirmed** (`src/ota_guard.*`,
bootloader app-rollback) and is only marked good after its first successful
`POST /jobs` — proof that WiFi, TLS, the API key and the backend contract all still
work on it. Until then:

- a **crash-loop** rolls back on the next reset (bootloader);
- a **hang** trips the task watchdog (`TASK_WDT_S`, 5 min) → reset → rollback;
- an image that boots but **never reaches the backend** (bad WiFi/TLS/API change,
  stuck in the setup portal…) is rolled back by a deadline task after
  `OTA_CONFIRM_DEADLINE_MS` (10 min).

The image it rolls back to then reports the failed version in its heartbeat
(`otaFailed`); the backend records it as `gateways/{id}.fwFailed`, **clears the pin**
so the same image isn't served straight back, and the Firmware card shows
"_X failed to boot — rolled back_". A gateway never OTAs while it is itself
unconfirmed, or while a rollback is still unreported.

### Automated end-to-end test

```bash
cd functions && node ota-e2e.mjs --gateway <gatewayId>
```

Against a real, online gateway: builds and publishes a throwaway version of the
current source, pins it, and waits for the gateway to run it; then publishes an image
built with `-DOTA_SELFTEST_CRASH` (aborts in `setup()`), pins it, and waits for the
gateway to report back on the good version with `fwFailed` set and the pin cleared;
then restores the original version and deletes the throwaway images. 15–40 min; run
it on a bench gateway before rolling a release to the fleet (`--skip-rollback` for
the quick half). Needs `pio` and application-default Google credentials.

Firmware images are **private** and served through the authenticated function.
Keep WiFi and lock credentials out of published builds. The portal stores the
bearer key in NVS on the device.

Two scripts:

- **`./dev.sh`** — build & flash a locally connected device over serial (bench work
  and the mandatory first flash).
- **`./deploy.sh`** — bump `FW_VERSION` and publish a new image to the fleet backend
  for OTA.

### Publishing a version, then rolling it out

1. Run `./deploy.sh`. It suggests the next patch version (bump it in `include/config.h`),
   asks which board(s) to build (default: both `esp32-wroom` and `esp32-c6`), uploads each
   `.bin` to the project's default Storage bucket, and prints the
   `firmware/<board>__<version>` catalog doc(s) to create.
2. Create those docs — this only *adds* the version to the dropdown, it doesn't push
   it anywhere.
3. In the fleet UI, open a gateway → **Firmware → Target version** and pick it. That
   gateway flashes it within a few minutes and its reported `fw` flips to the new
   version once it reboots. Pin an older version to roll a gateway back.

Canary first: run `ota-e2e.mjs` against a bench gateway, then pin the rest of the fleet.

### Prerequisites (one-time)

- **Enable Cloud Storage** on the Firebase project and deploy the rules + function:
  `firebase deploy --only storage,functions`.
- **The first OTA-capable firmware must be flashed over serial** (`./dev.sh`) —
  a device with no OTA code can't receive an update. This build also switches to the
  `min_spiffs.csv` partition table (larger dual-OTA app slots; see `platformio.ini`),
  which likewise can only be applied over serial. Both happen in that same first flash.

### One image, whole fleet — identity by WiFi MAC

`config.h` is compiled into the image, so a shared image can only carry *shared*
config. That's fine for fleet-wide values (`GATEWAY_API_BASE`, timing) — and for
**identity**, the gateway derives its id from its own **WiFi MAC** (`gw-aabbccddeeff`)
whenever `GATEWAY_ID` is left empty (the default). The MAC is eFuse-burned, unique,
and stable across reboots and OTA, so every device self-identifies and one published
image serves the whole board.

Leave `GATEWAY_ID` blank for fleet devices; set an explicit override only for a
bench/one-off you flash individually (a baked-in id would be handed to every device
that received an OTA of that image). A gateway's friendly display name is set in the
admin UI — the MAC id is just the stable key behind it.

## Op mapping

| Backend action       | BLE action                              |
| -------------------- | --------------------------------------- |
| `ensure_passcode`    | add permanent (or period, if `validTo`) |
| `remove_passcode`    | delete passcode                         |
| `ensure_card`        | add IC card by number                   |
| `remove_card`        | delete IC card                          |
| `ensure_fingerprint` / `remove_fingerprint` | reported as unsupported (no BLE builder yet) |

TTLock deletes passcodes/cards by their **value** (the code / card number), not by
a lock-assigned id — so the backend remembers each credential's value in `actual`
and carries it in the `remove` op's `payload.value`. The gateway deletes by that
value (leading zeros included). `ttlockId` is instead the lock's **MAC**: on a
successful `ensure` the gateway returns its MAC, which the backend stores as "which
physical lock confirmed this credential."

## Layout

```
include/
  config.example.h   copy → config.h: WiFi, API, timing, per-lock creds
src/
  main.cpp           the poll → scan → execute → report loop
  ble_scan.{h,cpp}   active-scan survey of nearby TTLocks (sightings)
  gwlog.{h,cpp}      serial log tee + ring buffer uploaded to the portal
  gateway_client.*   HTTP client for /jobs, /jobs/report, /gateway-logs, /wifi
  ttlock/            unchanged protocol + BLE layer (see git history for details)
```

## Production hardening

- API and OTA require HTTPS at compile time and use the ESP-IDF trust bundle
  with redirects disabled. MQTT also verifies TLS. The broker receives the
  gateway bearer key, so restrict configuration to your trusted broker and
  issue a separate revocable key per gateway. MQTT carries a wake hint only.
- Setup remains an open local WiFi network with an HTTP portal. Provision in
  a controlled environment. A blank API key keeps a saved key without sending
  it back to the browser. A reset or three consecutive 401s can reopen setup.
- OTA requires a valid catalog entry, matching Content-Length and complete
  image checksum. MD5 checks for transfer errors. It provides no independent
  proof of who published the firmware. Plan signed images, protected release
  keys, secure boot, flash and NVS encryption with a tested recovery process
  before enabling irreversible device settings.
- Treat the gateway as a lock administrator. A BLE CRC detects corruption
  but cannot authenticate a sender. The TTLock protocol is fixed by the lock.
- For post-quantum migration, evaluate hybrid TLS 1.3 (X25519MLKEM768) on the
  API and MQTT connections separately. Both current Arduino SDK builds have
  TLS 1.3 disabled. Test certificate validation, negotiated group, maximum
  heap use, reconnect time and OTA space on each board before rollout.
  See [RFC 10024](https://datatracker.ietf.org/doc/html/rfc10024).

### Security regression checks

Build both targets with `pio run -d gateway` before running the ArduinoJson
host checks. From the repository root run

```sh
python3 gateway/tests/poll_memory_check.py
python3 gateway/tests/ota_check.py
python3 gateway/tests/trace_check.py
c++ -std=c++17 gateway/tests/frame_test.cpp gateway/src/ttlock/frame.cpp -o /tmp/keyper-frame
/tmp/keyper-frame
(cd functions && npx tsc && node gateway-logs-check.mjs)
```

The host frame test stubs AES. Verify an authenticated battery read on a
bench lock and confirm that the cloud receives the result after a fresh boot.

### Wi-Fi recovery and diagnostics

The gateway keeps Wi-Fi awake while waiting for MQTT and making API requests.
After claiming a job, the ESP32-C6 temporarily enables minimum modem sleep
so BLE can hear lock advertisements more reliably. It restores the previous
Wi-Fi power mode before reporting, including on connection failure.
The main loop handles reconnection. Disconnect
and lost-IP events force a fresh join; repeated join failures cycle the radio and
ultimately reboot. C6 builds default to 802.11b/g/n compatibility (no 802.11ax);
set `WIFI_ENABLE_11AX true` in config.h to enable Wi-Fi 6 on a validated AP.
BLE still shares radio time even with modem sleep disabled.

Three HTTP transport failures spanning at least 60 seconds request a radio cycle
between jobs, even if the station still has an IP. Any HTTP response, including
4xx/5xx, clears that failure streak. Recovery is limited to once per five minutes;
a backend/DNS outage can also cause transport failures. Boot logs include the ESP
reset-reason code and heap figures; heartbeat payloads include resetReason and
heapMin alongside existing heap/heapBlock telemetry. Deploy the backend changes
to retain these diagnostic fields on the gateway record.

AP-side rekey, minimum RSSI, roaming and security policies still need checking
against the logged disconnect reason; firmware does not change AP settings or
weaken authentication. Prefer DHCP reservations for stable addresses. The optional
static-after-first-IP mode does not reserve that address on the DHCP server.

Host recovery check (no device required):

```sh
c++ -std=c++17 gateway/tests/network_health_test.cpp -o /tmp/keyper-network-test
/tmp/keyper-network-test
```

On hardware, test AP loss/restoration and DHCP renewal, then block backend transport
for over a minute. Confirm recovery without interrupting a lock job, and run beyond
the original 2–3-hour failure window with Wi-Fi and BLE active. An HTTP 500 response
should not cause a radio cycle.

### gw-1.1.16 — bounded job memory

HTTP responses stay in the native Arduino `String`, removing a second full-body
copy while TLS buffers are live. Request JSON is released before HTTPS calls;
job and result vectors reserve their capacity and move entries instead of copying
them. This release retains gw-1.1.15's Wi-Fi recovery and card validity handling.

Deploy the companion API change too: it leases one lock per poll, retaining the
configured operations-per-lock cap. The remaining jobs stay queued server-side.
The API also records heap, largest free block, minimum heap and reset reason.

Run `python3 gateway/tests/poll_memory_check.py` to exercise the actual decoder
with a 50-operation response, 32-bit card UIDs, schedules and invalid JSON. Build
the WROOM image with `pio run -d gateway -e esp32-wroom`. Live validation still
requires a gateway to install the image and complete BLE jobs without resetting.

### gw-1.1.17 — smaller BLE and logging footprint

Build NimBLE for one outgoing connection with peripheral/broadcaster roles disabled
on both boards. Keep at most 64 log lines, upload 20 per request, and move buffered
lines on upload/retry. Compared with 200 lines, the text cap drops by about 26 KB;
older offline logs are discarded sooner, while USB serial still receives all lines.
BLE session buffers are destroyed and balanced radio priority restored before
posting job results, including failed connections.

Run `python3 gateway/tests/heap_lifetime_check.py` for log overflow/retry ordering
and BLE cleanup before reports on success, missing credentials, connection failure
and failed reconnect. Both PlatformIO targets also assert the effective BLE limits
at compile time. A TLS heap warning alone does not mean the request failed;
NimBLE `rc=13` is a connection timeout, distinct from allocation failure (`rc=6`).

### Refreshing lock capabilities

Gateway firmware `gw-1.1.20` adds the read-only `read_features` operation used by
**Lock settings → Refresh capabilities**. It authenticates with the existing
admin credentials, reads `SEARCH_DEVICE_FEATURE`, and reports the raw feature
bytes. The backend updates the capability flags and last-check time only after a
valid response. It does not re-adopt the lock or replace its credentials.

**Try lockout settings anyway** uses the existing `set_param` command, including
on older gateway firmware. A lock can reject or ignore an unadvertised setting;
an acknowledgement still needs a check at the door.
