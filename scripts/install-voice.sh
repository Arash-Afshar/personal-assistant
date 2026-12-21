#!/usr/bin/env bash
# Opt-in voice setup for PA core.
#
# Voice transcription lives in pa-server (POST /api/sessions/{id}/voice and
# /api/transcribe), shelling out to the bundled voice-stt CLI. Nothing here
# runs by default: a fresh install has the code but no model, so the mic
# stays disabled (health voiceReady=false) until you run this once.
#
# Installs, in order:
#   1. voice-stt npm deps (transcribe-cpp) in <repo>/voice-stt
#   2. the Parakeet GGUF model (~730 MB) into $PA_STATE_DIR/models/
# ffmpeg is NOT installed for you (package managers differ); if it's
# missing, this script tells you how to install it and stops.
#
# Env overrides: PA_CORE_ROOT (default: parent of this script's dir),
# PA_STATE_DIR (default: ~/.local/state/pa), PA_VOICE_MODEL (skip download
# if already pointing at a model file).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${PA_CORE_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"
STATE_DIR="${PA_STATE_DIR:-$HOME/.local/state/pa}"
MODEL_NAME="parakeet-unified-en-0.6b-Q8_0.gguf"
MODEL_URL="https://huggingface.co/handy-computer/parakeet-unified-en-0.6b-gguf/resolve/main/${MODEL_NAME}"
# Pinned from the HF repo's LFS metadata (api/models/<repo>/tree/main).
# Verify after download so a tampered/mirrored file fails loudly.
MODEL_SHA256="4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795"
MODEL_SIZE=731357568
STT_DIR="$ROOT/voice-stt"

echo "PA voice setup from $ROOT (state: $STATE_DIR)"

if ! command -v ffmpeg >/dev/null 2>&1; then
  cat >&2 <<'EOF'
ffmpeg not found — it is required to convert mic audio to WAV.
Install it first, then re-run this script:
  macOS:   brew install ffmpeg
  Ubuntu:  sudo apt install ffmpeg
  Fedora:  sudo dnf install ffmpeg
  Arch:    sudo pacman -S ffmpeg
EOF
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] && [ -x "$HOME/.local/share/mise/installs/node/latest/bin/node" ]; then
  NODE_BIN="$HOME/.local/share/mise/installs/node/latest/bin/node"
fi
if [ -z "$NODE_BIN" ]; then
  echo "node not found — install Node.js >= 22, then re-run this script." >&2
  exit 1
fi
"$NODE_BIN" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' \
  || { echo "node >= 22 required (found $("$NODE_BIN" --version))" >&2; exit 1; }

if [ ! -f "$STT_DIR/package.json" ]; then
  echo "voice-stt package not found at $STT_DIR" >&2
  exit 1
fi
if [ ! -f "$STT_DIR/node_modules/transcribe-cpp/package.json" ]; then
  echo "Installing voice-stt dependencies in $STT_DIR ..."
  NPM_BIN="$(dirname "$NODE_BIN")/npm"
  [ -x "$NPM_BIN" ] || NPM_BIN="$(command -v npm || true)"
  [ -n "$NPM_BIN" ] || { echo "npm not found next to node or on PATH" >&2; exit 1; }
  # --ignore-scripts: only koffi (native FFI) needs a lifecycle script;
  # rebuild it explicitly so no other transitive dep's install script runs.
  (cd "$STT_DIR" && "$NODE_BIN" "$NPM_BIN" ci --ignore-scripts --omit=dev) \
    || (cd "$STT_DIR" && "$NODE_BIN" "$NPM_BIN" install --ignore-scripts --omit=dev)
  (cd "$STT_DIR" && "$NODE_BIN" "$NPM_BIN" rebuild koffi)
fi

MODEL_PATH="${PA_VOICE_MODEL:-$STATE_DIR/models/$MODEL_NAME}"
if [ -f "$MODEL_PATH" ]; then
  echo "Model already present: $MODEL_PATH"
else
  mkdir -p "$(dirname "$MODEL_PATH")"
  echo "Downloading Parakeet model (~730 MB) to $MODEL_PATH ..."
  command -v curl >/dev/null || { echo "curl not found — download the model manually from $MODEL_URL" >&2; exit 1; }
  TMP="${MODEL_PATH%.gguf}.gguf.partial"
  curl -fL --proto '=https' --tlsv1.2 --max-time 3600 --retry 3 -o "$TMP" "$MODEL_URL"
  SIZE="$(wc -c < "$TMP" | tr -d ' ')"
  if [ "$SIZE" -ne "$MODEL_SIZE" ]; then
    rm -f "$TMP"
    echo "Downloaded size $SIZE != expected $MODEL_SIZE bytes — discarding." >&2
    exit 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then SUM="$(sha256sum "$TMP" | awk '{print $1}')";
  elif command -v shasum >/dev/null 2>&1; then SUM="$(shasum -a 256 "$TMP" | awk '{print $1}')";
  else SUM=""; fi
  if [ -n "$SUM" ] && [ "$SUM" != "$MODEL_SHA256" ]; then
    rm -f "$TMP"
    echo "SHA-256 mismatch ($SUM != $MODEL_SHA256) — discarding download." >&2
    exit 1
  fi
  [ -z "$SUM" ] && echo "WARNING: no sha256sum/shasum found — downloaded model not hash-verified." >&2
  mv "$TMP" "$MODEL_PATH"
fi

echo "Voice ready. Restart pa-server (./scripts/ensure-pa-server.sh --restart) and /api/health should report voiceReady: true."
