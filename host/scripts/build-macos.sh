#!/usr/bin/env bash
# Build a macOS .app / .dmg. Must be run on macOS (or a macOS CI runner).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "build-macos.sh must run on macOS." >&2
  echo "On Linux you can still prepare the project; ship CI with:" >&2
  echo "  npm run build:macos" >&2
  exit 1
fi

echo "==> Packing PA Core"
./scripts/pack-core.sh

echo "==> Syncing UI"
./scripts/sync-ui.sh

echo "==> Installing npm deps"
npm install

echo "==> Tauri build (macOS)"
# Universal optional: CARGO_BUILD_TARGET=aarch64-apple-darwin / x86_64-apple-darwin
npx tauri build

echo
echo "Artifacts under: $ROOT/src-tauri/target/release/bundle/"
find "$ROOT/src-tauri/target/release/bundle" -type f 2>/dev/null | head -40 || true
