#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export DOCKER_CONTEXT=colima-keyper LOCAL_SWARM_TEST=1
export KEYPER_TENANT=${1:-demo}
if [[ -z ${KEYPER_IMAGE:-} ]]; then
  image_id=$(docker image inspect keyper-ts:local --format '{{.Id}}')
  export KEYPER_IMAGE="keyper-ts:${image_id#sha256:}"
  docker tag keyper-ts:local "$KEYPER_IMAGE"
fi
[[ $KEYPER_TENANT =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || exit 2
export OWNER_EMAIL="owner@$KEYPER_TENANT.invalid" MQTT_PUBLIC_HOST=mqtt
unset CLOUDFLARED_IMAGE KEYPER_SECRETS
umask 077
dir=backend/.local/$KEYPER_TENANT
if [[ ! -d $dir ]]; then
  mkdir -p "$dir"
  openssl rand -hex 24 > "$dir/postgres"
  openssl rand -hex 12 > "$dir/owner"
  printf 'postgresql://keyper:%s@db:5432/keyper' "$(cat "$dir/postgres")" > "$dir/database"
  printf '\n' > "$dir/pg_ca"
  printf 'mqtt://mqtt:1883' > "$dir/mqtt_url"
  printf '{"test-gateway":"%s"}' "$(openssl rand -hex 16)" > "$dir/mqtt_gateways"
fi
bash deploy/swarm.sh
echo "Local owner: $OWNER_EMAIL, password in $dir/owner"
# Emulate the per-tenant tunnel on this Mac only. Swarm's ingress would
# publish on every interface. A standalone bridge can bind to loopback.
stack=keyper-$KEYPER_TENANT
if ! docker inspect "$stack-loopback" >/dev/null 2>&1; then
  docker run -d --restart unless-stopped --network "${stack}_customer" \
    --name "$stack-loopback" -p "127.0.0.1:${LOCAL_PORT:-9010}:8080" \
    --user node node:22-bookworm-slim node -e '
      const net=require("node:net");
      net.createServer(c=>{
        const s=net.connect(8080,"app");
        c.on("error",()=>s.destroy());
        s.on("error",()=>c.destroy());
        c.pipe(s).pipe(c);
      }).listen(8080,"0.0.0.0");
    ' >/dev/null
fi
