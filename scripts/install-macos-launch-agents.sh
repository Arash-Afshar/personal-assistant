#!/usr/bin/env bash
# macOS equivalent of ensure-pa-server.sh: build and (re)load LaunchAgents
# for pa-server, agent-sidecar, pa-tsnet, and plugin-api (if present).
# ensure-pa-server.sh delegates here on Darwin. Usage: ./scripts/install-macos-launch-agents.sh [--restart]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLUGINS_PRIVATE="${PA_PLUGINS_PRIVATE:-$HOME/repos/pa-plugins-private}"
PORT="${PA_PORT:-8788}"
STATE="${PA_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/pa}"
FORCE_RESTART=0
for arg in "$@"; do case "$arg" in --restart) FORCE_RESTART=1 ;; esac; done

[[ "$(uname -s)" == "Darwin" ]] || { echo "install-macos-launch-agents.sh is macOS-only (got $(uname -s))" >&2; exit 1; }
[[ -f "$ROOT/Cargo.toml" && -d "$ROOT/web" && -d "$ROOT/agent-sidecar" ]] \
  || { echo "REFUSED: $ROOT does not look like a PA Core install" >&2; exit 1; }
command -v launchctl >/dev/null || { echo "launchctl not found" >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3 not found (needed to write plists)" >&2; exit 1; }

echo "Ensuring PA (macOS LaunchAgents) from $ROOT" >&2
mkdir -p "$STATE" "$HOME/Library/LaunchAgents"

# Shared sidecar secret (pa-server and sidecar both read/create this file).
if [[ ! -s "$STATE/sidecar.token" ]]; then
  umask 077
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32 >"$STATE/sidecar.token"
  else
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$STATE/sidecar.token"; echo >>"$STATE/sidecar.token"
  fi
  chmod 600 "$STATE/sidecar.token"
  echo "Wrote $STATE/sidecar.token" >&2
fi

# tsnet/go.mod pins Go 1.27.4; an older toolchain fails confusingly.
go_ok=0
if command -v go >/dev/null 2>&1 && go version | grep -Eq 'go1\.(2[7-9]|[3-9][0-9])\.'; then go_ok=1
elif command -v go >/dev/null 2>&1; then
  echo "WARNING: go $(go version | awk '{print $3}') is older than go 1.27 required by tsnet/go.mod — install Go >= 1.27 (brew install go) to enable phone HTTPS" >&2
else
  echo "WARNING: Go not found — cannot build pa-tsnet (phone HTTPS needs it)" >&2
fi

echo "Building pa-server (release)…" >&2
( cd "$ROOT" && env -u CARGO_TARGET_DIR cargo build -q --release -p pa-server --target-dir "$ROOT/target" )
( cd "$ROOT/agent-sidecar" && npm install --omit=dev --silent ) >&2 || echo "WARNING: npm install in agent-sidecar failed" >&2

TSNET_BIN="$ROOT/target/release/pa-tsnet"
if [[ "$go_ok" == 1 && -f "$ROOT/tsnet/main.go" ]]; then
  if [[ ! -x "$TSNET_BIN" ]] || find "$ROOT/tsnet" -newer "$TSNET_BIN" 2>/dev/null | grep -q .; then
    echo "Building pa-tsnet…" >&2
    ( cd "$ROOT/tsnet" && go build -o "$TSNET_BIN" . )
  fi
fi

PLUGIN_API_BIN=""
if [[ -f "$PLUGINS_PRIVATE/plugin-api/Cargo.toml" ]]; then
  PLUGIN_API_BIN="$PLUGINS_PRIVATE/plugin-api/target/release/pa-plugin-api"
  echo "Building pa-plugin-api (release)…" >&2
  ( cd "$PLUGINS_PRIVATE/plugin-api" && env -u CARGO_TARGET_DIR cargo build -q --release --bin pa-plugin-api --target-dir "$PLUGINS_PRIVATE/plugin-api/target" )
else
  echo "NOTE: no plugin-api at $PLUGINS_PRIVATE/plugin-api — skipping (core works without it; voice is in core, see scripts/install-voice.sh)" >&2
fi

# Write plists via python3 (XML-escapes paths; macOS ships python3).
ROOT="$ROOT" STATE="$STATE" PLUGINS_PRIVATE="$PLUGINS_PRIVATE" \
  TSNET_BIN="$TSNET_BIN" PLUGIN_API_BIN="$PLUGIN_API_BIN" GO_OK="$go_ok" \
python3 - <<'PY'
import os
from pathlib import Path
from xml.sax.saxutils import escape as esc
root, state = Path(os.environ["ROOT"]), Path(os.environ["STATE"])
agents = Path.home() / "Library" / "LaunchAgents"
def plist(label, args, cwd, env, logname):
    env_xml = "".join(f"<key>{esc(k)}</key><string>{esc(v)}</string>" for k, v in env.items())
    return f'''<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>{esc(label)}</string>
  <key>ProgramArguments</key><array>{''.join(f'<string>{esc(a)}</string>' for a in args)}</array>
  <key>WorkingDirectory</key><string>{esc(cwd)}</string>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key><dict>{env_xml}</dict>
  <key>StandardOutPath</key><string>{esc(state / logname + '.out.log')}</string>
  <key>StandardErrorPath</key><string>{esc(state / logname + '.err.log')}</string>
</dict></plist>
'''
node = os.popen("which node").read().strip() or "/usr/local/bin/node"
agents.mkdir(parents=True, exist_ok=True)
(agents / "app.pa.core.server.plist").write_text(plist(
    "app.pa.core.server", [str(root / "target/release/pa-server")], str(root),
    {"PA_REPO_ROOT": str(root), "PA_WEB_DIR": str(root / "web"), "PA_HOST": "127.0.0.1",
     "PA_PORT": "8788", "PA_SIDECAR_URL": "http://127.0.0.1:8791",
     "PA_PLUGIN_API_URL": "http://127.0.0.1:8792",
     "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"}, "pa-server"))
(agents / "app.pa.core.sidecar.plist").write_text(plist(
    "app.pa.core.sidecar", [node, str(root / "agent-sidecar/src/server.mjs")],
    str(root / "agent-sidecar"),
    {"PA_AGENT_HOST": "127.0.0.1", "PA_AGENT_PORT": "8791", "PA_REPO_ROOT": str(root),
     "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"}, "pa-sidecar"))
if os.environ["GO_OK"] == "1" and Path(os.environ["TSNET_BIN"]).is_file():
    (agents / "app.pa.core.tsnet.plist").write_text(plist(
        "app.pa.core.tsnet", [os.environ["TSNET_BIN"]], str(root),
        {"PA_TSNET_TARGET": "http://127.0.0.1:8788", "PA_TSNET_CONTROL": "127.0.0.1:8793",
         "PA_TSNET_STATE_DIR": str(state / "tsnet")}, "pa-tsnet"))
if os.environ["PLUGIN_API_BIN"] and Path(os.environ["PLUGIN_API_BIN"]).is_file():
    (agents / "app.pa.core.plugin-api.plist").write_text(plist(
        "app.pa.core.plugin-api", [os.environ["PLUGIN_API_BIN"]],
        os.environ["PLUGINS_PRIVATE"] + "/plugin-api",
        {"PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"}, "pa-plugin-api"))
PY

UID_NUM="$(id -u)"
load_agent() { # $1=label
  launchctl bootout "gui/$UID_NUM/$1" 2>/dev/null || true
  if launchctl bootstrap "gui/$UID_NUM" "$HOME/Library/LaunchAgents/$1.plist" 2>/dev/null; then
    echo "Loaded $1" >&2
  elif [[ "$FORCE_RESTART" == 1 ]]; then
    launchctl kickstart -k "gui/$UID_NUM/$1" && echo "Kickstarted $1" >&2
  else
    echo "WARNING: could not load $1 (see ~/Library/Logs/DiagnosticReports or launchctl print gui/$UID_NUM/$1)" >&2
  fi
}
# Order: sidecar + plugin-api first, then server, then tsnet.
load_agent app.pa.core.sidecar
[[ -f "$HOME/Library/LaunchAgents/app.pa.core.plugin-api.plist" ]] && load_agent app.pa.core.plugin-api
load_agent app.pa.core.server
[[ -f "$HOME/Library/LaunchAgents/app.pa.core.tsnet.plist" ]] && load_agent app.pa.core.tsnet

for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    echo "PA core ready on :${PORT}"
    curl -fsS "http://127.0.0.1:${PORT}/api/health" || true; echo
    curl -fsS --max-time 2 http://127.0.0.1:8793/status 2>/dev/null \
      | python3 -c "import sys,json; d=json.load(sys.stdin); print('PA tailnet HTTPS:', d.get('publicUrl') or '(sign in via the AuthURL in pa-tsnet.err.log)')" 2>/dev/null || \
      echo "PA tsnet: sign in via the AuthURL in $STATE/pa-tsnet.err.log"
    exit 0
  fi
  sleep 0.4
done
echo "PA core failed to become ready on :${PORT}" >&2
echo "Check: tail -n 50 $STATE/pa-server.err.log $STATE/pa-sidecar.err.log" >&2
exit 1
