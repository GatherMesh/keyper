# Keyper on Docker

Run commands from the repository root. One Linux application image contains the Quasar website, the TypeScript API and the background jobs. It uses the existing lock and gateway handlers with a PostgreSQL storage adapter. The runtime needs neither Firebase nor the Rust server. Existing databases are left alone. Start with an empty database for each new installation.

## Test on a Mac

Install Docker CLI, Buildx and Colima. Use the dedicated profile below so the test scripts never deploy to a remote Swarm. Initialize the Swarm only once.

```sh
colima start --profile keyper --cpu 4 --memory 5 --disk 24 --vm-type vz --activate=false
export DOCKER_CONTEXT=colima-keyper
docker swarm init
docker build -t keyper-ts:local -f backend/Dockerfile .
bash deploy/local-swarm.sh
docker stack services keyper-demo
```

Wait for [readiness](http://127.0.0.1:9010/ready), then open [Keyper](http://127.0.0.1:9010/#/locks). Sign in as `owner@demo.invalid` with the password in `backend/.local/demo/owner`. To update, repeat the build and local script. It tags the image by ID so Swarm detects changed builds.

This test stack adds local PostgreSQL and anonymous MQTT on a private network. A loopback proxy exposes only the web app. Use disposable test data. The local override disables secure cookies and MQTT TLS and uses node-local storage. Keep it off cloud nodes.

For the integration suite use Node 22 and a second disposable stack. Wait for two running app tasks and a healthy database before running the suite. It writes simulated locks, firmware and gateway data.

```sh
APP_REPLICAS=2 LOCAL_PORT=9011 bash deploy/local-swarm.sh smoke
docker stack services keyper-smoke
npm --prefix backend ci
npm --prefix backend run typecheck
npm --prefix backend test
docker rm -f keyper-smoke-loopback
docker stack rm --detach=false keyper-smoke
```

Removing a stack leaves the named database volume and external secrets in place. Keep its local credential directory. To suspend the entire test VM use `colima stop --profile keyper`.

## First cloud host

Start with one Linux Droplet acting as both manager and worker. It can restart a failed process. An outage of that Droplet still takes every app on it offline. Budget separately for database service, backups, registry, MQTT and transfer. Polling alone works if you can accept a delay before gateways receive new work.

```text
Customer hostname → Cloudflare Tunnel → customer overlay → app:8080 → customer PostgreSQL database
Gateway HTTPS     → same hostname → authenticated job polling and reports
Gateway MQTT/TLS  ← broker ← app publishes wake notifications
```

1. Install Docker Engine on the Droplet. From a trusted shell pointed at this host, run `docker swarm init --advertise-addr <private-ip>`. Restrict administration to trusted sources. Keep Swarm ports private, including traffic for [encrypted overlay networks](https://docs.docker.com/engine/network/drivers/overlay/). Never expose the Docker socket. The cloud stack publishes no host ports.
2. Build for the target CPU and push a release to a registry accessible by all nodes. For an x86 Droplet, use `docker buildx build --platform linux/amd64 -f backend/Dockerfile --build-arg COMMIT_SHA="$(git rev-parse --short HEAD)" -t registry.example.org/keyper:release --push .`. Record the registry manifest digest. Log in with pull credentials on the deploying client before deploying.
3. Provision one PostgreSQL database and one non-admin login **per customer** on a PostgreSQL 17 cluster. Use a private endpoint where available. The app needs to create tables, indexes and sequences in its database. Remove public connection rights on each tenant database, grant access only to its role and operational admins, and check cross-customer connections fail. See [PostgreSQL privileges](https://www.postgresql.org/docs/current/ddl-priv.html). For example, after creating the database and login, run the following as a database administrator.

```sql
REVOKE CONNECT, TEMPORARY ON DATABASE keyper_acme FROM PUBLIC;
GRANT CONNECT ON DATABASE keyper_acme TO keyper_acme_app;
-- Connect to keyper_acme before applying the next two grants.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO keyper_acme_app;
```

4. Create one [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) per customer. Configure a public HTTPS hostname with origin `http://app:8080`. Each tunnel sees only its stack's private network. Keep HTTPS enforced at the edge. Disable caching for `/admin/*` and `/api/*`. Rate-limit login attempts and avoid interactive browser challenges on gateway API routes. Another reverse proxy can replace the tunnel if attached to the correct overlay.
5. Give each customer a stable slug, a unique hostname and a private directory outside source control. Populate the secret files below using your secret manager. The application checks the database's recorded slug at startup. The bootstrap owner is created only on the first startup. Changing the file later does not reset their password.

| File | Contents |
| --- | --- |
| `database` | PostgreSQL URI with percent-encoded credentials, database name and no SSL query options |
| `pg_ca` | Managed PostgreSQL CA certificate in PEM format for TLS verification |
| `owner` | Random initial password of 8–256 characters, preferably 24 or more |
| `tunnel` | Token for this customer’s tunnel, only when using cloudflared |
| `mqtt_url` | Optional publisher URI such as `mqtts://user:password@broker.example.org:8883` |
| `mqtt_gateways` | Optional JSON object mapping each gateway ID to its own random broker password |

Set the deployment variables on a machine with Docker CLI access to the manager. Replace the sample domains, image digest, secret location and account before deploying.

```sh
export KEYPER_TENANT=acme OWNER_EMAIL=owner@acme.example
export KEYPER_SECRETS="$HOME/keyper-secrets/acme" SECRET_VERSION=v1
export KEYPER_IMAGE='registry.example.org/keyper@sha256:<release-digest>'
export CLOUDFLARED_IMAGE='cloudflare/cloudflared@sha256:1984c699f48667554b8249e4f4953bf3d217ec20a9f6974a3770fb79712087e4'
# Set these only after configuring broker credentials and access rules.
# export MQTT_PUBLIC_HOST=broker.example.org MQTT_PUBLIC_PORT=8883
bash deploy/swarm.sh
docker stack services keyper-acme
docker service ps keyper-acme_app
curl --fail https://acme.example.org/ready
```

Keep all desired optional service variables set on every deployment. The script uses `--prune`, so omitting the tunnel image removes that service. For secret rotation, provision replacements upstream, prepare a complete set of files and increment `SECRET_VERSION`. Existing Swarm secrets are immutable and reused by name. Retain the previous set until rollback is no longer needed, then revoke and remove obsolete credentials.

## Messaging and gateway setup

Gateways use the HTTPS API at the customer's hostname with the `/api` prefix. For immediate wake messages, configure a separate TLS MQTT listener reachable by the gateways. A normal HTTPS tunnel route does not serve a raw MQTT client. Use the updated firmware to use broker credentials. Older devices can keep polling.

For each gateway the broker username and client ID are the lowercase SHA-256 hex digest of `JSON.stringify([tenantSlug, gatewayId])`. Set the broker password to the corresponding value from `mqtt_gateways`. Require that client ID, and grant read access only to `keyper/v1/<clientId>/wake`. Grant the customer publisher write access only to that customer's specific wake topics. Never use a global wildcard across customers. Bind the gateway to its API key in Keyper. The gateway obtains its MQTT settings over authenticated HTTPS.

The PostgreSQL outbox retries failed notifications for up to five minutes. Duplicate wakes are possible. A gateway must obtain a job lease over HTTPS before acting. An MQTT outage leaves HTTPS polling available. The readiness endpoint checks the database, so monitor broker and tunnel availability separately.

## Growth and recovery

- Start with one app and one tunnel replica. PostgreSQL holds sessions, leases, schedules, queued messages and firmware. A rolling deployment temporarily starts an extra app. Allow for three PostgreSQL connections and up to 256 MiB of app memory per task, plus tunnel, daemon and OS overhead. Load-test actual gateway activity before placing more customers. A database advisory lock serializes each customer's domain writes.
- Add workers on the private network using the instructions from `docker swarm join-token worker`. Keep join tokens private. Confirm registry, database and broker connectivity from new nodes. Joining a worker adds capacity. It does not automatically redistribute existing tasks. For planned maintenance, use `docker node update --availability drain NODE` only when another node has room. Restore it with `--availability active`.
- For manager fault tolerance use three managers on separate hosts. Two managers still require both to be online. Set `APP_REPLICAS=2` and `TUNNEL_REPLICAS=2` when needed and redeploy. Verify placement on separate hosts and test failover. Swarm does not provision VMs or autoscale these services. See [Docker's Swarm administration guide](https://docs.docker.com/engine/swarm/admin_guide/).
- Use a new immutable image digest per release. Monitor service tasks and `/ready`. A detected rollout failure triggers rollback. For a manual rollback use `docker service rollback keyper-acme_app` and restore the previous deployment variables. Keep migrations compatible with both versions. An image rollback does not restore database state.
- Back up each database, deployment settings, secret material and Swarm manager state. Test restoring into an isolated network with outbound delivery disabled. Separate databases, credentials and overlays isolate app access. A shared host administrator, database administrator or compromised manager can still access multiple tenants. Use dedicated hosts and independent database instances when that trust boundary is unacceptable.

## On premises

Use the same image with Docker Compose, PostgreSQL and TLS Mosquitto. From the repository root with Docker, Python 3 and OpenSSL available, run the following once for a local lab.

```sh
python3 deploy/init-site.py lab localhost owner@lab.invalid test-gateway
docker compose -f deploy/compose.yml --env-file backend/.local/site-lab/site.env up -d --build --wait
(cd backend && NODE_EXTRA_CA_CERTS=.local/site-lab/ca.pem node test/site.mjs)
```

The lab test needs `npm --prefix backend ci`. Trust the site's `ca.pem` in the test client before opening [the local HTTPS site](https://localhost:8444/). The password is in the same directory in `owner`. Stop the lab with `docker compose -f deploy/compose.yml --env-file backend/.local/site-lab/site.env down`. Keep the named volume and back it up.

For a real site, replace the slug, host, owner and list of gateway IDs before initialization. Use a DNS name resolvable on the LAN and set `BIND_ADDRESS` to the server's LAN address in the generated `site.env`. Allow HTTPS on 8444 and MQTT over TLS on 8883 from the site network. Provision the site's CA on browsers and gateways. Keep the CA private key offline and renew the leaf certificates before their 365-day expiry. The initializer refuses to replace an existing site. For disconnected installations, build or preload the images and generate the site files before going offline.
