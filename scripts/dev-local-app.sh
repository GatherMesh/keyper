#!/usr/bin/env bash
set -euo pipefail

# Keep Functions compiled while Quasar runs its own hot-reload server.
./functions/node_modules/.bin/tsc --project functions/tsconfig.json --watch --preserveWatchOutput &
watch_pid=$!
trap 'kill "$watch_pid" 2>/dev/null || true' EXIT

npm run dev:local:app
