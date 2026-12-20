# PA Host

## Contents

- [Prerequisites (end-user machine)](#prerequisites-end-user-machine)
- [Develop](#develop)
- [Ship executables](#ship-executables)
  - [Linux](#linux)
  - [macOS](#macos)
- [Layout](#layout)
- [Finishing setup](#finishing-setup)


Desktop **runtime control surface** for **PA Core**. Tauri 2 + Rust + HTML/CSS.

Users run a single executable (macOS or Linux). PA Host is a **dashboard + control surface, not a setup wizard**: it assumes PA has already been installed on the machine by a coding agent (see the [Install](../README.md#install) section of the main README — the same prompt lives on the [aranite guide](https://aranite.com/blog/personal-assistant/)). When PA is healthy it opens straight to the dashboard:

- **Dashboard** — QR + pair URL + copyable pair code, service health, restart, open PA in browser, uninstall.
- **Not configured** — if PA isn't set up yet, it just links to GitHub ([Arash-Afshar/personal-assistant](https://github.com/Arash-Afshar/personal-assistant)) and the aranite guide, with a **Check status** button for when the agent finishes.

PA Host has no in-app agent picker, folder extract button, Tailscale sign-in, Cursor login, or setup prompt. Broader product docs: [`docs/onboarding.html`](../docs/onboarding.html), [`docs/SECURITY.md`](../docs/SECURITY.md). This README covers build, ship, and runtime paths only.

### Deferred Tauri commands (CLI / coding-agent only)

The UI does not call these; they stay registered for scripts and agents that still drive the old install path:

`list_agents`, `probe_tailscale`, `ensure_tailscale`, `tailscale_login`, `probe_voice_model`, `ensure_voice_model`, `cursor_auth_status`, `cursor_sign_in`, `cursor_auth_login_cancel`, `git_status`, `install_pa_core`, `finish_onboarding`, `complete_onboarding`, `pick_install_directory`, `enable_tailscale_serve`, `set_voice_enabled`, `git_commit_now`, `open_git_install`, `save_agent_choice`.

Progress for long legacy jobs is **not** emitted to the UI (`finish-progress` was removed); use CLI logging or `journalctl` on service units.

`get_snapshot` keeps the same JSON shape but does **not** run Tailscale/voice/git probes or agent detection — those nested objects are idle placeholders. Call the deferred commands above when a script needs live data.

## Prerequisites (end-user machine)

See the [Install](../README.md#install) section of the main README for the full checklist (Node sidecar, optional Go for tsnet, phone Tailscale app, Pi or Cursor on the host). The bundled zip includes a prebuilt `pa-server` (and ideally `pa-tsnet`) for the OS you built on.

## Develop

```bash
cd host                  # from a pa-core checkout
./scripts/pack-core.sh    # embed ../ (+ release pa-server) as resources/pa-core.zip
# SKIP_SERVER_BUILD=1 ./scripts/pack-core.sh   # faster UI-only iteration
./scripts/sync-ui.sh      # ui/ → frontend/
npm install
npm run dev               # Linux: forces X11 + disables dmabuf (WebKit)
```

Rust tests:

```bash
npm run test:rust
```

## Ship executables

### Linux

```bash
./scripts/build-linux.sh
# → src-tauri/target/release/pa-host
# → src-tauri/target/release/bundle/… (deb / rpm / AppImage when available)
```

### macOS

Run on a Mac (or macOS CI):

```bash
./scripts/build-macos.sh
# → .app / .dmg under src-tauri/target/release/bundle/
```

## Layout

| Path | Role |
|------|------|
| `ui/` | Source HTML/CSS/JS |
| `frontend/` | Synced copy for Tauri (`scripts/sync-ui.sh`) |
| `resources/pa-core.zip` | Bundled PA Core (from `pack-core.sh`) |
| `src-tauri/` | Rust: snapshot, services, Tailscale probe, QR |

State: `~/.local/state/pa-host/config.json`. Runtime PA data: `~/.local/state/pa/`.

### Finishing setup

When the agent configures PA, Host shows the dashboard automatically once `/api/health` is OK, `installDir` is set, and `device.token` exists (or the user clicks **Check status**). The agent can also set `"onboardingComplete": true` in Host `config.json` directly.
