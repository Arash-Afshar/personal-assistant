# pa-core

Personal assistant core: Rust bridge, vanilla web PWA, pluggable plugins, memory, extensible agent sidecar (**Pi** is the default FOSS agent path; **Cursor** via the proprietary `@cursor/sdk` is an optional fallback and needs a Cursor subscription).

Plugins are **not** in this repo. By convention they live beside the core checkout:

- Private (default for new plugins): `~/repos/pa-plugins-private`
- Public (explicit open-source plugins; e.g. Todos): `~/repos/pa-plugins-public`

Runtime data (SQLite, tokens, uploads, logs, `todos.json`) lives under `~/.local/state/pa/` and is never part of this or the plugins git trees. Config: `~/.config/pa/config.toml` (see [`config.example.toml`](./config.example.toml)).

See [docs/onboarding.html](./docs/onboarding.html) (architecture & packages), [docs/plugins.md](./docs/plugins.md), [docs/SECURITY.md](./docs/SECURITY.md) (trust model), and [AGENTS.md](./AGENTS.md) (agent/operator notes — keep personal machine details in gitignored `AGENTS.local.md`).

## Contents

- [Quick start](#quick-start)
  - [Desktop control surface (PA Host)](#desktop-control-surface-pa-host)
  - [Verify with plugins installed](#verify-with-plugins-installed)
- [Architecture](#architecture)
- [Install](#install)
  - [Agent setup prompt](#agent-setup-prompt)

## Quick start

```bash
# 1. Agent sidecar
cd agent-sidecar && npm install && npm start

# 2. Core (another terminal)
cargo run -p pa-server

# 3. Open + pair (required; API is auth-gated by default)
open http://127.0.0.1:8788
# Pairing token (loopback only): http://127.0.0.1:8788/pair
```

Phone / Tailscale clients must pair once and keep the device cookie. Pair only on the host (direct loopback) — never fetch `/pair` over Tailscale. Remote HTTPS is provided by **embedded Tailscale** (`pa-tsnet`, no Funnel): the host machine does not need the Tailscale app; phones still do (same account). Do **not** set `localhost_open = true` for remote access — that would weaken device-token auth.

### Desktop control surface (PA Host)

Optional Tauri app in `host/`: a **dashboard + control surface, not a setup wizard** — it assumes PA was installed by a coding agent (see [Install](#install) below). When PA is healthy it opens straight to the dashboard: QR + pair URL, pair code, health, restart, open PA, uninstall. If not configured it only links to [GitHub](https://github.com/Arash-Afshar/personal-assistant) and the [aranite guide](https://aranite.com/blog/personal-assistant/) with a **Check status** button. See [host/README.md](host/README.md). CLI quick start above still works without Host.

### Verify with plugins installed

```bash
./scripts/ensure-pa-server.sh --restart
./scripts/plugin-smoke.sh   # local-only (gitignored); see below
```

With plugins installed, `./scripts/plugin-smoke.sh` verifies `/api/plugins`, a plugin's `/plugin/<id>/`, and one proxied plugin API (needs a paired `device.token`). It is not shipped runnable — copy `scripts/plugin-smoke.sh.example` to `scripts/plugin-smoke.sh` and adapt it to your plugins.

## Architecture

Full package map, ports, auth, and data flow: **[docs/onboarding.html](./docs/onboarding.html)**.

```
web (PWA) → pa-server (Rust) → agent-sidecar (Node) → Pi (default) / Cursor fallback
                 ↓
            plugins (plugins dirs)
                 ↓
            SQLite + memory profile/cards/digests
            (+ gzipped audit log of every agent event / tool call)
```

Chat and memory live in one SQLite file (`~/.local/state/pa/pa.sqlite`). A separate, gzip-compressed audit log records every agent event and full tool call forever by default; it never affects chat history and can be exported (locally only) or truncated at any time — see [docs/SECURITY.md](./docs/SECURITY.md#audit-log).

## Install

PA is installed by a coding agent, not by PA Host. Copy the prompt below (or the copy on the [aranite guide](https://aranite.com/blog/personal-assistant/)) into your coding agent on the hosting machine — Pi, Claude Code, Codex, or Cursor/Grok — and let it finish. Then open PA Host: when PA is healthy it shows the QR code and pair URL.

### Agent setup prompt

````text
# PA (Personal Assistant) — install PA on this machine

You are setting up PA for the user, from scratch. The user pasted this
instruction from https://aranite.com/blog/personal-assistant/ into you (their coding agent).
Work through every step, then tell the user what to do next. Do not ask
them to do terminal work and do them yourself unless a step truly needs their
browser / account sign-in. Guide them through such cases one step at a time.

PA is a personal assistant that runs **on the user's own machine**:
a Rust server + web app (PWA) they open on their phone, an agent
sidecar that talks to a coding agent (Pi, Claude Code, Codex, or
Grok/Cursor), and embedded Tailscale so the phone reaches the
host privately over their tailnet. Nothing is hosted by a third party.

## 0. Check prerequisites first

- A coding agent you can run here. PA has real connectors for **Pi,
  Claude Code, Codex, and Cursor** — detect which are installed
  (`pi`, `claude`, `codex`, `cursor` on PATH) and ask the user which
  one they want as the default instead of assuming.
- Node.js (for the sidecar), Rust/Cargo (to build pa-server), git.
- On the phone: the **Tailscale app**, signed in with the same account
  as the host. The host machine itself uses PA's embedded pa-tsnet —
  do not require the Tailscale desktop app on the host.
- If anything is missing, install it or tell the user exactly what to
  install and why, then continue.

## 1. Ask where to clone personal-assistant, then clone it

**Ask the user where they want PA installed before cloning — do not
assume any other path.** Suggest a sensible default only
if they want one (e.g. a `personal-assistant` folder under their home directory
or wherever they keep projects), then use exactly the path they pick.

```bash
git clone https://github.com/Arash-Afshar/personal-assistant.git <INSTALL_DIR>   # the path the user chose
cd <INSTALL_DIR>
```

If the user already has a personal-assistant checkout, ask whether to use that
one instead — and do not clobber local changes.

## 2. Start the stack

From the install root (contains `Cargo.toml`, `web/`,
`scripts/ensure-pa-server.sh`):

```bash
./scripts/ensure-pa-server.sh
```

On Linux this builds and starts user systemd units: `pa-core-server`,
`pa-core-agent-sidecar`, `pa-plugin-api` (if present), and
`pa-core-tsnet`. On macOS the same script delegates to
`scripts/install-macos-launch-agents.sh` (LaunchAgents for server,
sidecar, tsnet, and plugin-api if present). Read the output; fix
failures before continuing.
The architecture, ports, and docs live in `docs/onboarding.html`,
`docs/SECURITY.md`, and `docs/plugins.md` in the install tree.

## 3. Configure `~/.config/pa/config.toml`

Ensure the file exists. Minimum fields (use `~`, never a hardcoded
username; `<INSTALL_DIR>` is the checkout from step 1):

```toml
host = "127.0.0.1"
port = 8788
state_dir = "~/.local/state/pa"
web_dir = "<INSTALL_DIR>/web"
sidecar_url = "http://127.0.0.1:8791"
plugin_api_url = "http://127.0.0.1:8792"
localhost_open = false
default_agent = "pi"   # "pi" | "claude" | "codex" | "cursor" — the one the user picked in step 0
voice_enabled = false
plugins_dirs = [
  "<INSTALL_DIR>/../pa-plugins-private",   # wherever the user keeps plugins (omit if none yet)
  "<INSTALL_DIR>/../pa-plugins-public",
]
```

Point `web_dir` at the real install directory. Set `voice_enabled =
true` only if the user wants local voice (make sure to ask the user if they want it) **and**
plugin-api is installed and running: mic transcription is forwarded to
the sibling `plugin-api` (`/api/transcribe`), which lives in the
plugins repo, not this one. To enable voice: clone
`pa-plugins-private` (or wherever the user keeps plugins), build/start
`plugin-api` (the ensure script picks it up once
`$PA_PLUGINS_PRIVATE/plugin-api/pa-plugin-api.service` exists; on macOS,
`install-macos-launch-agents.sh` does the same), install `ffmpeg` +
`voice-stt` dependencies, and fetch the Parakeet GGUF model. Verify
`curl -s http://127.0.0.1:8788/api/health` reports `"voiceReady": true`
— if it is `false` the mic is disabled in the shell, so either finish
the plugin-api install or set `voice_enabled = false`.
`localhost_open` must stay `false` for remote access — remote HTTPS comes from pa-tsnet, not
from opening the loopback port.

## 4. Coding agent (sidecar)

Use the agent the user picked in step 0 — all four are first-class
connectors in `agent-sidecar/src/providers/`:

- **Pi** — persistent RPC: `pi --mode rpc` on PATH, config under `~/.pi`.
- **Claude Code** — official `@anthropic-ai/claude-agent-sdk`
  (`query()` with `canUseTool`, resumed via `options.resume`); uses
  the user's Claude login. (The t3code pattern — do not hand-roll a
  `claude -p` subprocess.)
- **Codex** — `codex app-server` JSON-RPC protocol (`thread/start` /
  `turn/start`); uses the user's Codex login. (The t3code pattern —
  do not hand-roll a `codex exec` subprocess.)
- **Grok/Cursor** — `@cursor/sdk` fallback; authenticate via the sidecar
  auth flow or `CURSOR_API_KEY`.

Verify from the install dir, then check the provider list:

```bash
cd agent-sidecar && npm install && npm start   # once, to verify
curl -s http://127.0.0.1:8791/v1/providers     # chosen agent should show available: true
```

See `agent-sidecar/README.md`. Do not leave the sidecar without a
working provider.

## 5. Tailscale via embedded pa-tsnet (no Funnel)

Guide the user through creating a Tailscale account and installing it on their phone.

- PA serves HTTPS on the node's `*.ts.net` name through pa-tsnet,
  which `ensure-pa-server.sh` usually handles. Check the tsnet
  status / logs for the AuthURL and open it in a browser so the user
  can sign in.
- Enable **MagicDNS** and **HTTPS certificates** in the Tailscale
  admin DNS page if they are not already on.
- Phones need the Tailscale app on the **same account**; the host
  uses pa-tsnet only. No public exposure, no Funnel.

## 6. Finish and verify

```bash
cd <INSTALL_DIR>
./scripts/ensure-pa-server.sh --restart
curl -sf http://127.0.0.1:8788/api/health
```

Confirm `~/.local/state/pa/device.token` exists — that is the secret
used for phone pairing. Never commit it or any runtime state to git.

## 7. Run PA Host (the desktop control surface)

PA Host is the small desktop app that shows the QR code / pair URL
and service health. There is no prebuilt download, so build it
from the checkout:

```bash
cd <INSTALL_DIR>/host
./scripts/build-linux.sh   # Linux -> src-tauri/target/release/pa-host
# macOS: ./scripts/build-macos.sh   (must be run on a Mac)
```

Then run the built app. When it opens PA
should show the QR code and pair URL. Tell the user to scan the QR
with their phone camera (Tailscale app signed in first), then open the
pair URL on the host only — never fetch `/pair` over Tailscale.
Next, guide the users into adding the PA into a PWA app on their phone.
On iPhone the Home Screen PWA has its own storage, so if pairing was
done in Safari/Chrome (e.g. from a Camera QR scan) the installed PWA
may still ask to pair — enter the pair code **inside the Home Screen
PWA** (the HttpOnly cookie usually carries over, but the second pair
step is expected on some iOS versions).


## Security reminders

- Device auth gates `/plugin/*` and the pairing token in the QR —
  treat `device.token` as a secret. See `docs/SECURITY.md`.
- Runtime data stays under `~/.local/state/pa/` — never in git.
- Keep `localhost_open = false`.
````
