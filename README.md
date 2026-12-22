# Keyper

Keyper manages access to smart locks from a Quasar web and mobile app.
ESP32 gateways apply access changes over Bluetooth. The repository also
includes RFID reader firmware. Start with the local emulators below, or use
the PostgreSQL or standalone Rust deployment.

## Before connecting hardware

Use test devices and an isolated environment for development. The app caches
lock credentials in browser storage for offline operation. Use a dedicated,
trusted device and clear site data before handing it to another operator.
Keep logs, firmware builds, database exports and local configuration private.

This source distribution omits the factory pairing key. Existing enrolled
locks use their individual credentials. New lock adoption requires separately
provisioned pairing material. See the [gateway guide](gateway/README.md).
The TypeScript core accepts a pairing key as the third argument to `initLock`.

## TypeScript and PostgreSQL

See the [Docker deployment guide](deploy/README.md) for the Firebase-free Quasar
and Node image, single-node Swarm, customer isolation, gateway messaging and
on-premises Compose installation.

## Install the dependencies

```bash
yarn install --frozen-lockfile
npm --prefix functions ci
```

## Standalone Rust installation

Run `npm run build:rust` to build the existing frontend into the Rust executable.
Then initialise and run it from `server/`:

```sh
./target/release/keyper init --host 127.0.0.1
./target/release/keyper serve --web-bind 127.0.0.1:9000
```

Open [Keyper](http://127.0.0.1:9000/) and create an organisation. The standalone
server has its own SQLite database and runs without Firebase. Initialise once
per data directory. See the [Rust server guide](server/README.md) for gateway
connection, firmware publishing and verification.

## Local development

Install Node.js 22, Java 21 or newer, and the Firebase CLI (`npm install -g firebase-tools`).
From the repository root, run:

```bash
npm run dev:local
```

This starts the Auth, Firestore, Functions, Storage and Pub/Sub emulators in the isolated
`demo-keyper` project, builds and watches Cloud Functions, and runs Quasar with hot reload.

| Service     | URL                                                         |
| ----------- | ----------------------------------------------------------- |
| Keyper      | http://localhost:9000                                       |
| Emulator UI | http://127.0.0.1:14000                                      |
| Gateway API | http://127.0.0.1:15001/demo-keyper/australia-southeast1/api |
| Auth        | http://127.0.0.1:19099                                      |
| Firestore   | http://127.0.0.1:18080                                      |
| Storage     | http://127.0.0.1:19199                                      |
| Pub/Sub     | http://127.0.0.1:18085                                      |

On the first run, use **Create your organisation** to register a local owner with
any test email and password. Create API keys from the app if you need to test the
gateway API. The CLI saves Auth, Firestore and Storage data to `.firebase/keyper-dev`
on a clean shutdown (Ctrl+C), then restores it on the next run.

Cloud Scheduler's timer is not emulated. Run a scheduled function on demand, for example:

```bash
curl -X POST http://127.0.0.1:15001/demo-keyper/australia-southeast1/reconcileSweep-0
```

If the emulators are already running, `npm run dev:local:app` starts just the
emulator-connected frontend.

## Using your own Firebase project

For `npm run dev` or a cloud build, export the web app configuration in your
shell before starting Quasar. Use only client configuration here. These
values are included in the browser bundle.

```sh
export KEYPER_FIREBASE_PROJECT='your-project-id'
export KEYPER_FIREBASE_API_KEY='your-web-api-key'
export KEYPER_FIREBASE_APP_ID='your-web-app-id'
# Optional for a non-default Storage bucket
# export KEYPER_FIREBASE_BUCKET='your-project-id.appspot.com'
```

Use `firebase use --add` or specify `--project` when deploying. Set
`FIREBASE_PROJECT` separately for firmware publishing, AWS setup and the OTA
test. Review the destination before deploying. For native releases, configure
your own Apple signing team or Android signing credentials locally.

### Build the app for production

```bash
npm run build
```

### Customize the configuration

See [Configuring quasar.config.js](https://v2.quasar.dev/quasar-cli-vite/quasar-config-js).
