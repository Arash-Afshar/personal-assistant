#!/usr/bin/env bash
# Copy ui/ → frontend/ for Tauri frontendDist.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
rm -rf "$ROOT/frontend"
mkdir -p "$ROOT/frontend"
cp -a "$ROOT/ui/." "$ROOT/frontend/"
echo "Synced ui/ → frontend/"
