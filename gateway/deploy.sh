#!/usr/bin/env bash
# Deploy — bump the firmware version and publish it to the fleet backend.
#
# Shared by gateway/ and cardreader/ (cardreader/deploy.sh is a symlink here); it
# runs in whichever product directory it was invoked from, and that directory's
# name is the catalog `product`. Bumps FW_VERSION in include/config.h, then for each
# selected board (the envs in platformio.ini's default_envs) builds the image,
# uploads the .bin (OTA) and .factory.bin (Settings → flash over USB) to the
# project's default Cloud Storage bucket (private — see storage.rules), and writes
# the `firmware/<board>__<version>` catalog doc.
# Publishing only ADDS the version to the UI dropdowns; a gateway rolls out by
# pinning it (gateway detail → Firmware → Target version), a card reader by
# flashing it over USB from Settings.
#
# To flash a locally connected device over serial instead, use ./flash.sh.
#
# Prereqs: platformio (pio), and gcloud/gsutil authenticated to the project.
set -eo pipefail
cd "$(dirname "$0")"

CONFIG_H="include/config.h"
PRODUCT="$(basename "$PWD")"  # gateway | cardreader
# Board keys = the envs platformio.ini builds by default.
ALL_BOARDS=($(sed -nE 's/^default_envs *= *//p' platformio.ini | tr ',' ' '))
# The project default bucket. Newer Firebase projects use <project>.firebasestorage.app;
# older ones <project>.appspot.com. Must be the SAME bucket the functions read from
# (getStorage().bucket()). Override with FIREBASE_STORAGE_BUCKET if yours differs.
PROJECT="${FIREBASE_PROJECT:?Set FIREBASE_PROJECT to your Firebase project ID}"
BUCKET="${FIREBASE_STORAGE_BUCKET:-$PROJECT.firebasestorage.app}"

if ! command -v pio >/dev/null 2>&1; then
  echo "error: platformio (pio) not found. Install it: pip install platformio" >&2
  exit 1
fi
[[ "$PRODUCT" == gateway ]] && PRODUCT_HINT=" — cp include/config.example.h include/config.h first" || PRODUCT_HINT=""
if [[ ! -f "$CONFIG_H" ]]; then
  echo "error: $CONFIG_H not found${PRODUCT_HINT}." >&2
  exit 1
fi

# Suggest the next patch version: split the "gw-" prefix from the numeric tail and
# bump its last component (gw-1.0.0 → gw-1.0.1). Unparseable → suggest as-is.
bump_version() {
  local v="$1" prefix nums
  prefix="${v%%[0-9]*}"
  nums="${v#"$prefix"}"
  if [[ "$nums" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
    echo "${prefix}${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.$((BASH_REMATCH[3] + 1))"
  else
    echo "$v"
  fi
}

current="$(grep -oE '#define FW_VERSION "[^"]*"' "$CONFIG_H" | sed -E 's/.*"(.*)"/\1/' || true)"
if [[ -z "$current" ]]; then
  echo "error: could not read FW_VERSION from $CONFIG_H" >&2
  exit 1
fi

suggested="$(bump_version "$current")"
echo "Current FW_VERSION: $current"
read -rp "Version to publish [$suggested]: " VERSION
VERSION="${VERSION:-$suggested}"

if [[ "$VERSION" != "$current" ]]; then
  echo "Bumping FW_VERSION to \"$VERSION\" in $CONFIG_H"
  sed -i.bak -E "s/#define FW_VERSION \"[^\"]*\"/#define FW_VERSION \"$VERSION\"/" "$CONFIG_H"
  rm -f "$CONFIG_H.bak"
fi

echo
echo "Board(s) to build & publish at $VERSION:"
echo "  1) all (${ALL_BOARDS[*]}, default)"
for i in "${!ALL_BOARDS[@]}"; do echo "  $((i + 2))) ${ALL_BOARDS[$i]}"; done
read -rp "Select [1]: " choice
if [[ "${choice:-1}" =~ ^[0-9]+$ ]] && (( choice >= 2 && choice - 2 < ${#ALL_BOARDS[@]} )); then
  BOARDS=("${ALL_BOARDS[$((choice - 2))]}")
else
  BOARDS=("${ALL_BOARDS[@]}")
fi

# Build → upload → print catalog doc for one board.
publish_board() {
  local board="$1"
  echo
  echo "── $board @ $VERSION ─────────────────────────────────────────────────"
  pio run -e "$board"

  local bin=".pio/build/$board/firmware.bin"
  local factory=".pio/build/$board/firmware.factory.bin"
  [[ -f "$bin" ]] || { echo "error: build output missing: $bin" >&2; exit 1; }
  [[ -f "$factory" ]] || { echo "error: build output missing: $factory" >&2; exit 1; }

  # Lowercase-hex MD5 (what the ESP32 Update lib verifies) + byte size.
  local md5 size object
  if command -v md5sum >/dev/null 2>&1; then
    md5="$(md5sum "$bin" | awk '{print $1}')"
  else
    md5="$(md5 -q "$bin")"  # macOS
  fi
  size="$(wc -c < "$bin" | tr -d ' ')"
  object="firmware/$board/$VERSION.bin"
  local factoryObject="firmware/$board/$VERSION.factory.bin"

  echo "Uploading $bin -> gs://$BUCKET/$object ..."
  if command -v gsutil >/dev/null 2>&1; then
    gsutil cp "$bin" "gs://$BUCKET/$object"
    gsutil cp "$factory" "gs://$BUCKET/$factoryObject"
  else
    echo "  gsutil not found — upload $bin to gs://$BUCKET/$object and" >&2
    echo "  $factory to gs://$BUCKET/$factoryObject manually" >&2
    echo "  (Firebase console → Storage → upload into firmware/$board/)" >&2
  fi

  echo "Adding catalog doc firmware/${board}__${VERSION} ..."
  curl -sf -X PATCH \
    "https://firestore.googleapis.com/v1/projects/$PROJECT/databases/(default)/documents/firmware/${board}__${VERSION}" \
    -H "Authorization: Bearer $(gcloud auth print-access-token)" \
    -H "Content-Type: application/json" \
    -d "{\"fields\":{\"product\":{\"stringValue\":\"$PRODUCT\"},\"board\":{\"stringValue\":\"$board\"},\"version\":{\"stringValue\":\"$VERSION\"},\"object\":{\"stringValue\":\"$object\"},\"factoryObject\":{\"stringValue\":\"$factoryObject\"},\"md5\":{\"stringValue\":\"$md5\"},\"size\":{\"integerValue\":\"$size\"},\"createdAt\":{\"timestampValue\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}}}" \
    >/dev/null || { echo "error: catalog write failed — create firmware/${board}__${VERSION} manually (board/version/object/md5/size)" >&2; exit 1; }
}

for b in "${BOARDS[@]}"; do
  publish_board "$b"
done

cat <<EOF

── Published $PRODUCT $VERSION for: ${BOARDS[*]} ───────────────────────────────
EOF
if [[ "$PRODUCT" == gateway ]]; then cat <<EOF
This only puts $VERSION in the fleet UI dropdown. To roll it out, open a gateway → Firmware → Target version → $VERSION; it flashes
within a few minutes and its reported \`fw\` flips to $VERSION once it reboots. Pin
an older version to roll a gateway back. A version that fails to boot rolls itself
back and is unpinned (see README "A bad image rolls itself back").
EOF
else cat <<EOF
Card readers have no OTA: flash $VERSION onto each one from Settings → Flash a
device over USB (Device: Card reader), or locally with ./flash.sh.
EOF
fi
