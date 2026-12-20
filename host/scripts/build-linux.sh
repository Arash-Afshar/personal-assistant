#!/usr/bin/env bash
# Build a Linux executable / package (AppImage + deb when tooling allows).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "==> Packing PA Core"
./scripts/pack-core.sh

echo "==> Syncing UI"
./scripts/sync-ui.sh

echo "==> Installing npm deps"
npm install

echo "==> Tauri build (Linux)"
export WEBKIT_DISABLE_DMABUF_RENDERER="${WEBKIT_DISABLE_DMABUF_RENDERER:-1}"
npx tauri build

echo
echo "Artifacts under: $ROOT/src-tauri/target/release/bundle/"
find "$ROOT/src-tauri/target/release/bundle" -type f 2>/dev/null | head -40 || true
echo
echo "Binary: $ROOT/src-tauri/target/release/pa-host"
