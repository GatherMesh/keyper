#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if ! command -v cargo >/dev/null 2>&1; then
  source "$HOME/.cargo/env"
fi
KEYPER_RUST=1 npm run build
cargo build --manifest-path server/Cargo.toml --release --locked
