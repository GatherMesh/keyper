#!/usr/bin/env bash
# Provision secrets once per version, then apply only this tenant's stack.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${KEYPER_TENANT:?Set KEYPER_TENANT}" "${OWNER_EMAIL:?Set OWNER_EMAIL}" "${KEYPER_IMAGE:?Set KEYPER_IMAGE}"
[[ $KEYPER_TENANT =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || exit 2
export SECRET_VERSION=${SECRET_VERSION:-v1}
[[ $SECRET_VERSION =~ ^[A-Za-z0-9_-]+$ ]] || exit 2
dir=${KEYPER_SECRETS:-backend/.local/$KEYPER_TENANT}
files=( -c deploy/stack.yml )
secrets=( database pg_ca owner )
if [[ -n ${MQTT_PUBLIC_HOST:-} ]]; then
  files+=( -c deploy/mqtt.yml )
  secrets+=( mqtt_url mqtt_gateways )
fi
if [[ -n ${CLOUDFLARED_IMAGE:-} ]]; then
  files+=( -c deploy/tunnel.yml )
  secrets+=( tunnel )
fi
if [[ ${LOCAL_SWARM_TEST:-} == 1 ]]; then
  [[ $(docker context show) == colima-keyper ]] || { echo "Use the isolated colima-keyper context"; exit 2; }
  files+=( -c deploy/local-test.yml )
  secrets+=( postgres )
else
  [[ $KEYPER_IMAGE =~ @sha256:[0-9a-f]{64}$ && -s "$dir/pg_ca" ]] || { echo "Cloud deployments require a pinned image digest and pg_ca"; exit 2; }
  if [[ -n ${CLOUDFLARED_IMAGE:-} && ! $CLOUDFLARED_IMAGE =~ @sha256:[0-9a-f]{64}$ ]]; then
    echo "Pin CLOUDFLARED_IMAGE by digest"
    exit 2
  fi
fi
docker stack config "${files[@]}" >/dev/null
for key in "${secrets[@]}"; do
  name="${KEYPER_TENANT}_${key}_${SECRET_VERSION}"
  if ! docker secret inspect "$name" >/dev/null 2>&1; then
    docker secret create "$name" "$dir/$key" >/dev/null
  fi
done
docker stack deploy "${files[@]}" --prune --resolve-image never --with-registry-auth "keyper-$KEYPER_TENANT"
