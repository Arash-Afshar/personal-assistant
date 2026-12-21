#!/usr/bin/env bash
# Ensure pa-core server, agent-sidecar, plugin-api, and embedded Tailscale (pa-tsnet) are up.
# Phone HTTPS is via tsnet ListenTLS on the private tailnet (no Funnel, no system Tailscale Serve).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLUGINS_PRIVATE="${PA_PLUGINS_PRIVATE:-$HOME/repos/pa-plugins-private}"
PORT="${PA_PORT:-8788}"
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/pa"
SIDECAR_URL="${PA_SIDECAR_URL:-http://127.0.0.1:8791}"
TSNET_CONTROL="${PA_TSNET_CONTROL:-http://127.0.0.1:8793}"
FORCE_RESTART=0
for arg in "$@"; do
  case "$arg" in
    --restart) FORCE_RESTART=1 ;;
  esac
done
[[ "${PA_RESTART:-0}" == "1" ]] && FORCE_RESTART=1

# ROOT is whatever tree this script lives in (dev checkout or Host install dir).
# Only refuse the discontinued legacy archive — do not require the folder to be
# named "pa-core" (Host users may install anywhere).
is_legacy_archive() {
  local p="$1"
  case "$p" in
    */pa-legacy-archived|*/pa-legacy-archived/*) return 0 ;;
  esac
  # Old path ~/repos/pa (directory, not a symlink to pa-core).
  if [[ "$p" == "$HOME/repos/pa" || "$p" == "$HOME/repos/pa"/* ]]; then
    if [[ -d "$HOME/repos/pa" && ! -L "$HOME/repos/pa" ]]; then
      return 0
    fi
  fi
  return 1
}

looks_like_pa_core() {
  local p="$1"
  [[ -f "$p/Cargo.toml" && -d "$p/web" && -d "$p/agent-sidecar" && -f "$p/scripts/ensure-pa-server.sh" ]]
}

if is_legacy_archive "$ROOT"; then
  echo "REFUSED: ensure-pa-server.sh will not run from the legacy archive ($ROOT)" >&2
  echo "Use a PA Core install (Host-extracted tree or a pa-core checkout)." >&2
  exit 1
fi
if ! looks_like_pa_core "$ROOT"; then
  echo "REFUSED: $ROOT does not look like a PA Core install (need Cargo.toml, web/, agent-sidecar/)." >&2
  exit 1
fi
# Voice transcription is in core, but the model / voice-stt deps are
# opt-in. Flag it loudly instead of silently starting a stack whose mic
# can never transcribe (health still reports voiceReady=false).
if grep -Eq '^\s*voice_enabled\s*=\s*true' "${PA_CONFIG:-$HOME/.config/pa/config.toml}" 2>/dev/null \
   && [[ ! -f "${PA_VOICE_MODEL:-$HOME/.local/state/pa/models/parakeet-unified-en-0.6b-Q8_0.gguf}" ]]; then
  echo "WARNING: voice_enabled = true but the voice model is not installed — mic transcription will fail." >&2
  echo "  Run ./scripts/install-voice.sh (opt-in, ~730 MB) or set voice_enabled = false." >&2
fi
if [[ -e "$HOME/repos/pa" && ! -L "$HOME/repos/pa" ]]; then
  echo "WARNING: $HOME/repos/pa exists (legacy). This ensure uses ROOT=$ROOT" >&2
fi
# macOS has no systemd user session — use LaunchAgents instead.
if [[ "$(uname -s)" == "Darwin" ]]; then
  exec bash "$ROOT/scripts/install-macos-launch-agents.sh" "$@"
fi

echo "Ensuring PA from $ROOT" >&2
mkdir -p "$STATE"
# Shared secret for pa-server ↔ agent-sidecar (/v1 requires Bearer).
if [[ ! -s "$STATE/sidecar.token" ]]; then
  umask 077
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32 >"$STATE/sidecar.token"
  else
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$STATE/sidecar.token"
    echo >>"$STATE/sidecar.token"
  fi
  chmod 600 "$STATE/sidecar.token"
  echo "Wrote $STATE/sidecar.token" >&2
fi
UNIT_DST="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$UNIT_DST"

install_unit() {
  local src="$1" name="$2" root_sub="${3:-$ROOT}"
  sed "s|@ROOT@|$root_sub|g; s|@PLUGINS_PRIVATE@|$PLUGINS_PRIVATE|g" "$src" >"$UNIT_DST/$name"
}

install_unit "$ROOT/scripts/systemd/pa-agent-sidecar.service" "pa-core-agent-sidecar.service"
install_unit "$ROOT/scripts/systemd/pa-server.service" "pa-core-server.service"
install_unit "$ROOT/scripts/systemd/pa-tsnet.service" "pa-core-tsnet.service"
PLUGIN_API_ROOT="$PLUGINS_PRIVATE/plugin-api"
if [[ -f "$PLUGIN_API_ROOT/pa-plugin-api.service" ]]; then
  install_unit "$PLUGIN_API_ROOT/pa-plugin-api.service" "pa-plugin-api.service" "$PLUGIN_API_ROOT"
fi
# Optional plugin periodic jobs shipped beside plugin-api (discover *.service / *.timer).
if [[ -d "$PLUGIN_API_ROOT" ]]; then
  shopt -s nullglob
  for unit_path in "$PLUGIN_API_ROOT"/pa-plugin-*.service "$PLUGIN_API_ROOT"/pa-plugin-*.timer; do
    unit="$(basename "$unit_path")"
    # Skip the main plugin-api unit (installed above).
    [[ "$unit" == "pa-plugin-api.service" ]] && continue
    install_unit "$unit_path" "$unit" "$PLUGIN_API_ROOT"
  done
  shopt -u nullglob
fi

# Prefer release binary if present; rebuild when sources newer.
# Echoes "rebuilt" on stdout when cargo runs so callers can restart the unit.
build_server() {
  cd "$ROOT"
  if [[ ! -x "$ROOT/target/release/pa-server" ]] \
    || find crates Cargo.toml Cargo.lock -newer "$ROOT/target/release/pa-server" 2>/dev/null | grep -q .; then
    echo "Building pa-server (release)…" >&2
    # Always write into this checkout's target/ — agents/CI may export a
    # sandbox CARGO_TARGET_DIR that would leave systemd on a stale binary.
    env -u CARGO_TARGET_DIR cargo build -q --release -p pa-server --target-dir "$ROOT/target"
    echo rebuilt
  fi
}

# Optional sibling plugin-api (Rust). Echoes "rebuilt" when cargo runs.
# Extra bins (e.g. plugin-specific CLIs) are built when their sources exist.
build_plugin_api() {
  local plugin_root="$PLUGINS_PRIVATE/plugin-api"
  local bin="$plugin_root/target/release/pa-plugin-api"
  if [[ ! -f "$plugin_root/Cargo.toml" ]]; then
    echo "NOTE: no plugin-api at $plugin_root — skipping (core works without it)" >&2
    return 0
  fi
  # Extra bins: every [[bin]] in the plugin-api workspace except pa-plugin-api
  # itself (generic — plugin repos add their own CLI bins without core changes).
  local extra_bins=()
  while IFS= read -r b; do
    [[ -n "$b" && "$b" != "pa-plugin-api" ]] && extra_bins+=("$b")
  done < <(awk '/^\[\[bin\]\]/{inbin=1; next} /^\[/{inbin=0} inbin && /^[[:space:]]*name[[:space:]]*=/ {gsub(/[[:space:]" ]/, "", $0); sub(/^name=/, "", $0); print}' "$plugin_root/Cargo.toml")
  local need_build=0
  if [[ ! -x "$bin" ]] \
    || find "$plugin_root/src" "$plugin_root/Cargo.toml" "$plugin_root/Cargo.lock" -newer "$bin" 2>/dev/null | grep -q .; then
    need_build=1
  fi
  for b in "${extra_bins[@]}"; do
    if [[ ! -x "$plugin_root/target/release/$b" ]]; then
      need_build=1
    fi
  done
  if [[ "$need_build" == "1" ]]; then
    local -a cargo_bins=(--bin pa-plugin-api)
    for b in "${extra_bins[@]}"; do
      cargo_bins+=(--bin "$b")
    done
    echo "Building pa-plugin-api${extra_bins[*]:+ + ${extra_bins[*]}} (release)…" >&2
    (
      cd "$plugin_root"
      env -u CARGO_TARGET_DIR cargo build -q --release --target-dir "$plugin_root/target" \
        "${cargo_bins[@]}"
    )
    echo rebuilt
  fi
}

# Embedded Tailscale (Rex-style tsnet). Echoes "rebuilt" when go build runs.
build_tsnet() {
  local bin="$ROOT/target/release/pa-tsnet"
  local src="$ROOT/tsnet"
  if [[ ! -f "$src/main.go" ]]; then
    echo "WARNING: missing $src/main.go — skipping pa-tsnet" >&2
    return 0
  fi
  if ! command -v go >/dev/null 2>&1; then
    echo "WARNING: Go not found — cannot build pa-tsnet (phone HTTPS needs it)" >&2
    return 0
  fi
  # tsnet/go.mod pins Go 1.27.4; an older toolchain fails confusingly.
  if ! go version | grep -Eq 'go1\.(2[7-9]|[3-9][0-9])\.'; then
    echo "WARNING: go $(go version | awk '{print $3}') is older than go 1.27 required by tsnet/go.mod — skipping pa-tsnet; install Go >= 1.27" >&2
    return 0
  fi
  mkdir -p "$ROOT/target/release"
  if [[ ! -x "$bin" ]] \
    || find "$src" -newer "$bin" 2>/dev/null | grep -q .; then
    echo "Building pa-tsnet…" >&2
    ( cd "$src" && go build -o "$bin" . )
    echo rebuilt
  fi
}

tsnet_public_url() {
  curl -fsS --max-time 2 "${TSNET_CONTROL%/}/status" 2>/dev/null \
    | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('publicUrl') or '').strip())" 2>/dev/null \
    || true
}

is_up() {
  curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1
}

# Persist in-flight Cursor agent ids so pa-server can resume them after this restart.
snapshot_pending_resume() {
  python3 - "$STATE/pending-resume.json" "$STATE/pa.sqlite" "$SIDECAR_URL" <<'PY'
import datetime, json, os, sqlite3, sys, urllib.request

out_path, db_path, sidecar_url = sys.argv[1], sys.argv[2], sys.argv[3]
agents = {}

if os.path.isfile(db_path):
    try:
        con = sqlite3.connect(db_path)
        con.row_factory = sqlite3.Row
        cols = {r[1] for r in con.execute("PRAGMA table_info(sessions)")}
        agent_col = "harness_agent_id" if "harness_agent_id" in cols else "cursor_agent_id"
        rows = con.execute(
            f"""
            SELECT t.id AS turn_id, t.session_id, s.{agent_col} AS harness_agent_id, s.provider, s.model, p.cwd
            FROM turns t
            JOIN sessions s ON s.id = t.session_id
            JOIN projects p ON p.id = s.project_id
            WHERE t.state NOT IN ('terminal','failed','cancelled','timed_out')
            """
        )
        for row in rows:
            aid = (row["harness_agent_id"] or "").strip()
            if not aid:
                continue
            agents[row["session_id"]] = {
                "sessionId": row["session_id"],
                "agentId": aid,
                "turnId": row["turn_id"],
                "cwd": row["cwd"],
                "provider": row["provider"],
                "model": row["model"],
            }
        con.close()
    except Exception as err:
        print(f"pending-resume sqlite: {err}", file=sys.stderr)

try:
    with urllib.request.urlopen(sidecar_url.rstrip("/") + "/v1/turns/busy", timeout=2) as resp:
        busy = json.loads(resp.read().decode())
    for row in busy.get("turns") or []:
        sid = str(row.get("sessionId") or "").strip()
        aid = str(row.get("agentId") or "").strip()
        if not sid or not aid:
            continue
        cur = agents.get(sid, {"sessionId": sid})
        cur["agentId"] = aid
        if row.get("turnId"):
            cur["turnId"] = row["turnId"]
        agents[sid] = cur
except Exception:
    pass

pending = {
    "writtenAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "reason": "ensure-pa-server --restart",
    "agents": list(agents.values()),
}
os.makedirs(os.path.dirname(out_path), exist_ok=True)
tmp = out_path + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(pending, fh, indent=2)
os.replace(tmp, out_path)
print(f"pending-resume: {len(pending['agents'])} agent(s)", file=sys.stderr)
PY
}

if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user status >/dev/null 2>&1; then
  echo "systemd user session unavailable" >&2
  exit 1
fi

BUILD_RESULT="$(build_server)"
PLUGIN_API_BUILD="$(build_plugin_api)"
TSNET_BUILD="$(build_tsnet)"
if [[ "$BUILD_RESULT" == *rebuilt* || "$PLUGIN_API_BUILD" == *rebuilt* || "$TSNET_BUILD" == *rebuilt* ]]; then
  FORCE_RESTART=1
fi
systemctl --user daemon-reload
CORE_UNITS=(pa-core-agent-sidecar.service pa-core-server.service pa-core-tsnet.service)
OPTIONAL_UNITS=()
[[ -f "$UNIT_DST/pa-plugin-api.service" ]] && OPTIONAL_UNITS+=(pa-plugin-api.service)
shopt -s nullglob
for t in "$UNIT_DST"/pa-plugin-*.timer; do
  OPTIONAL_UNITS+=("$(basename "$t")")
done
shopt -u nullglob

systemctl --user enable "${CORE_UNITS[@]}" "${OPTIONAL_UNITS[@]}" >/dev/null 2>&1 || true

# Legacy archive units must never bind :8788/:8791. Disable + mask every ensure.
for legacy in \
  pa-server.service \
  pa-agent-runtime.service
do
  systemctl --user stop "$legacy" 2>/dev/null || true
  systemctl --user disable "$legacy" 2>/dev/null || true
  systemctl --user mask "$legacy" 2>/dev/null || true
done

if [[ "$FORCE_RESTART" == "1" ]]; then
  snapshot_pending_resume || true
  systemctl --user reset-failed "${CORE_UNITS[@]}" "${OPTIONAL_UNITS[@]}" 2>/dev/null || true
  systemctl --user restart "${CORE_UNITS[@]}"
  if [[ ${#OPTIONAL_UNITS[@]} -gt 0 ]]; then
    systemctl --user restart "${OPTIONAL_UNITS[@]}" 2>/dev/null || \
      systemctl --user start "${OPTIONAL_UNITS[@]}" 2>/dev/null || true
  fi
else
  systemctl --user start "${CORE_UNITS[@]}"
  if [[ ${#OPTIONAL_UNITS[@]} -gt 0 ]]; then
    systemctl --user start "${OPTIONAL_UNITS[@]}" 2>/dev/null || true
  fi
fi

for _ in $(seq 1 30); do
  if is_up; then
    PUBLIC="$(tsnet_public_url)"
    echo "PA core ready on :${PORT}"
    curl -fsS "http://127.0.0.1:${PORT}/api/health" || true
    echo
    if [[ -n "$PUBLIC" ]]; then
      echo "PA tailnet HTTPS: ${PUBLIC} (embedded tsnet → :${PORT}, no Funnel)"
    else
      echo "PA tsnet: sign in via Host or check: curl -s ${TSNET_CONTROL%/}/status"
    fi
    exit 0
  fi
  sleep 0.4
done

echo "PA core failed to become ready on :${PORT}" >&2
systemctl --user --no-pager --full status "${CORE_UNITS[@]}" >&2 || true
[[ -f "$UNIT_DST/pa-plugin-api.service" ]] && \
  systemctl --user --no-pager --full status pa-plugin-api.service >&2 || true
exit 1
