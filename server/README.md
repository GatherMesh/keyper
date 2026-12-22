# Keyper standalone Rust server

The `keyper` executable serves the existing Quasar application, HTTPS gateway
API, MQTT broker, embedded SQLite database and scheduled backend work. The
standalone application uses its own accounts, organisations and stored records.
No Firebase or AWS service is required at runtime. The first launch starts with
an empty organisation catalogue. Firebase accounts and documents are not
imported automatically.

## Build and start

From the repository root, with Node 22+, installed npm dependencies and stable
Rust:

```sh
npm run build:rust
cd server
./target/release/keyper init --host 127.0.0.1   # once per empty data directory
./target/release/keyper serve --web-bind 127.0.0.1:9000
```

Open [Keyper](http://127.0.0.1:9000/) and choose **Create an organisation** to
set up the first Owner of a local tenant. The browser listener is optional and
loopback-only. The same application is available over the gateway TLS listener
at [https://127.0.0.1:8443/](https://127.0.0.1:8443/).
The generated private CA is at `server/data/ca.pem`.

The build compiles the frontend into `dist/rust` and embeds those files in the
release executable. Node.js, the source tree and external databases are required
only for building. Copy `server/target/release/keyper` to another machine of the
same OS/architecture and initialise its data directory there.

## Gateway connection

For a real installation generate the certificate for a stable server DNS name,
bind HTTPS/MQTT to a reachable address on TCP 443, and configure the gateway to
use that server's `/api` base and private CA. Mint a tenant API key using the
application's API Keys page. A gateway that polls with the key joins that tenant
and appears in the application. Its existing firmware contract is used for
lock discovery, operation leases and reports, configuration, MQTT wakes and
ESP-NOW mesh setup.

Publish a gateway firmware image and optional USB factory image to the local
catalogue with the same executable. The admin UI can then pin the version or
fetch the USB image.

```sh
./target/release/keyper publish-firmware esp32-wroom gw-1.2.0 app.bin --factory factory.bin
```

The standalone server provides `/api/codes`, `/api/cards` and `/api/mcp` for
clients with a tenant API key. Slack and Resend are optional integrations that
use the credentials explicitly configured in Settings.

## Legacy gateway-profile simulation

Run these commands from `server/`. Building requires stable Rust and a
native C toolchain. Only the simulator and integration test require `uv`
and Python. If Cargo isn't on your path, run `source "$HOME/.cargo/env"`.

```sh
cargo build --release --locked
./target/release/keyper init --host 127.0.0.1
./target/release/keyper serve
```

Run `init` only once, with an empty data directory. The default listener is
`127.0.0.1:8443`. In a second terminal, start the simulated gateway.

```sh
uv run tests/gateway.py --simulate
```

This simulator exercises the CLI-enrolled gateway-profile test path, which is
separate from the tenant fleet in the admin app. It enrols `gw-sim` on first use and saves its private credential
in `data/sim.key`. It checks the profile and polls every 15 seconds as well
as on MQTT wakes. Use a third terminal to check it.

```sh
curl --cacert data/ca.pem https://127.0.0.1:8443/api/healthz
./target/release/keyper status
./target/release/keyper wake gw-sim
./target/release/keyper status
```

The wake count should increase after about a second. MQTT status is the
gateway's report at its last poll. `keyper return gw-sim` ends the simulator
without contacting Firebase. Restart it with the same simulation command.
Use Ctrl+C to stop a foreground server. No system service is installed.

## Physical bench gateway

Use a **separate data directory** and a stable LAN DNS name that resolves
on the gateway. A loopback address cannot reach the host from an ESP32.
On the bench machine, set `KEYPER_DATA` in each terminal or pass `--data`
to every command. For example, replace the hostname, address and device ID
below with the bench values.

```sh
export KEYPER_DATA="$HOME/.keyper-bench"
./target/release/keyper init --host bench.example.org
./target/release/keyper enroll gw-aabbccddeeff
./target/release/keyper serve --bind 0.0.0.0:443 --local-ip 192.168.1.20
```

The current ESP32 firmware uses TCP 443 for MQTT. The listener routes TLS
connections offering ALPN `mqtt` to the broker and serves HTTPS on the same
port. The optional `--local-ip` rejects connections to other local addresses
on a wildcard socket. Restrict inbound access to your test network. Where
binding port 443 requires privileges, use a TCP forward from 443 to an
unprivileged port and preserve the TLS handshake and ALPN.

In **Gateway → Server connection**, select the existing Firebase key and
use the following standalone profile values.

| Field | Value |
| --- | --- |
| HTTPS API base | `https://bench.example.org/api` |
| Standalone gateway key | The one-time output of `keyper enroll` |
| Private CA certificate | Contents of `$KEYPER_DATA/ca.pem` |

Keep `server.key` private. Test and save the profile, then switch only a
dedicated direct-WiFi test device. Check `keyper status` for its heartbeat
and use `keyper wake <id>` to test MQTT. Send `keyper return <id>` to
request a return to Firebase. The request expires after five minutes. A
real poll consumes it once, so requeue if the response was lost. Verify
the Firebase heartbeat **before** using `keyper revoke <id>` to remove an
enrolment. Revocation also disconnects that device's MQTT session.

## What is stored

- The private data directory contains `keyper.db` (SQLite WAL with FULL
  synchronous commits), TLS material and the host advertised for MQTT.
  The server stores hashes of random gateway keys. The local simulator
  separately retains its own key. Keep all of this outside version control.
- The generated server certificate is valid for one year. The CA signing
  key is discarded. For a longer deployment supply a managed certificate
  chain and key as `server.pem` and `server.key`, restart the process and
  update gateway trust before the current certificate expires.
- Tenant records, WiFi configuration, gateway status, desired and confirmed
  credentials, lock secrets, job leases, audit logs, firmware images, accounts
  and sessions are stored in SQLite. Passwords use Argon2id hashes. Session
  tokens and legacy gateway enrolment keys are hashed; tenant API keys and lock
  secrets are kept in the private database for the gateway protocol. Restrict
  filesystem access to the data directory.
- The CLI-enrolled legacy simulator records heartbeat counters and can test
  return-to-Firebase delivery. It deliberately has empty lock job lists.
- The embedded broker accepts clean sessions with one exact QoS 1
  subscription, `keyper/v1/<clientId>/wake`. It denies gateway publishing,
  wildcards and other devices' topics. The CLI updates a per-device SQLite
  sequence checked every 500 ms by connected sessions. Wakes coalesce.
  Polling remains available when MQTT is down.

## Verification

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --release --locked
uv run tests/gateway.py
python3 tests/control_plane.py
```

The integration test uses a temporary database and ephemeral loopback
ports. It checks the profile probes, TLS 1.2 with a private CA, authorised
and refused MQTT sessions, topic isolation, wake delivery, forced restart,
pending return delivery and credential revocation.
