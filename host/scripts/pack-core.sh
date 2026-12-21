#!/usr/bin/env bash
# Bundle PA Core (parent repo) into resources/pa-core.zip for the installer.
# Optionally builds and embeds target/release/pa-server for this OS (SKIP_SERVER_BUILD=1 to skip).
set -euo pipefail
HOST="$(cd "$(dirname "$0")/.." && pwd)"
CORE="$(cd "$HOST/.." && pwd)"
OUT="$HOST/resources/pa-core.zip"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# The checkout folder may be named anything (e.g. `personal-assistant`,
# the clone dir the user picked) — only require it to look like PA Core.
# The zip still uses a top-level `pa-core/` entry, which install.rs strips.
if [[ ! -f "$CORE/Cargo.toml" || ! -d "$CORE/web" || ! -d "$CORE/agent-sidecar" || ! -f "$CORE/tsnet/main.go" ]]; then
  echo "REFUSED: $CORE does not look like a PA Core checkout (need Cargo.toml, web/, agent-sidecar/, tsnet/main.go)" >&2
  exit 1
fi

mkdir -p "$HOST/resources" "$TMP/pa-core"

if [[ "${SKIP_SERVER_BUILD:-0}" != "1" ]]; then
  echo "Building pa-server (release) for bundle…"
  ( cd "$CORE" && cargo build --release -p pa-server )
  if command -v go >/dev/null 2>&1 && [[ -f "$CORE/tsnet/main.go" ]]; then
    # tsnet/go.mod pins a recent Go; an older toolchain fails with a confusing
    # error, so say exactly what is needed before trying.
    if ! go version | grep -Eq 'go1\.(2[7-9]|[3-9][0-9])\.'; then
      echo "WARNING: go $(go version | awk '{print $3}') is older than the go 1.27 required by tsnet/go.mod — skipping pa-tsnet (install Go >= 1.27, then re-run)" >&2
    else
      echo "Building pa-tsnet for bundle…"
      mkdir -p "$CORE/target/release"
      ( cd "$CORE/tsnet" && go build -o "$CORE/target/release/pa-tsnet" . )
    fi
  else
    echo "WARNING: Go missing or no tsnet/ — bundle will build pa-tsnet on first ensure" >&2
  fi
fi

# Copy tree excluding build artifacts, nested host package, and local state.
rsync -a \
  --exclude '.git/' \
  --exclude 'target/' \
  --exclude '**/node_modules/' \
  --exclude 'host/' \
  --exclude '.pa-uploads/' \
  --exclude '*.sqlite' \
  --exclude '*.sqlite-*' \
  --exclude '*.token' \
  --exclude '.env' \
  --exclude '.env.*' \
  --exclude 'AGENTS.local.md' \
  --exclude 'config.toml' \
  --exclude '.DS_Store' \
  --exclude 'voice-stt/node_modules/' \
  "$CORE/" "$TMP/pa-core/"

# Embed the prebuilt server so first-run does not require compiling on the user's machine.
if [[ -x "$CORE/target/release/pa-server" ]]; then
  mkdir -p "$TMP/pa-core/target/release"
  cp -a "$CORE/target/release/pa-server" "$TMP/pa-core/target/release/pa-server"
  echo "Included prebuilt pa-server"
else
  echo "WARNING: no prebuilt pa-server — install will need Rust to compile on first start" >&2
fi
if [[ -x "$CORE/target/release/pa-tsnet" ]]; then
  mkdir -p "$TMP/pa-core/target/release"
  cp -a "$CORE/target/release/pa-tsnet" "$TMP/pa-core/target/release/pa-tsnet"
  echo "Included prebuilt pa-tsnet"
else
  echo "WARNING: no prebuilt pa-tsnet — install will need Go to compile on first start" >&2
fi

# Ensure scripts are executable inside the archive.
chmod +x "$TMP/pa-core/scripts/"*.sh 2>/dev/null || true

rm -f "$OUT"
( cd "$TMP" && zip -qr "$OUT" pa-core )
SIZE="$(wc -c < "$OUT" | tr -d ' ')"
echo "Wrote $OUT ($SIZE bytes)"
