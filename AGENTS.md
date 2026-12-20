# Agent instructions — PA (pa-core)

**PA** means this repo (`pa-core`) plus its plugins. When the user says “PA”, “the app”, “add a plugin”, etc., work here — not elsewhere. You do not need them to say “PA Core”.

Optional machine-local notes may live in `AGENTS.local.md` (gitignored). Prefer that file for host-specific paths, timer schedules, and other operator noise.

## Repos

Typical layout (override with env / `~/.config/pa/config.toml` as needed; systemd sets `PA_WEB_DIR` over `web_dir` — see `config.example.toml`):

| Repo | Path | Role |
|------|------|------|
| **pa-core** | `~/repos/pa-core` | Public core (shell, server, sidecar, Host) |
| **pa-plugins-private** | `~/repos/pa-plugins-private` | Default home for new plugins + personal backends |
| **pa-plugins-public** | `~/repos/pa-plugins-public` | Open-source plugins only when the user explicitly asks (e.g. Todos) |

Product work stays in `pa-core` (+ plugins dirs). Live units are `pa-core-server`, `pa-core-agent-sidecar`, `pa-plugin-api`, and `pa-core-tsnet` on `:8788` / `:8791` / `:8792` / `:8793` (all loopback-only; remote access via pa-tsnet over Tailscale).

## Stack

**Rust** `pa-server` + **JS** `web/` PWA + **Node** `agent-sidecar/` (Pi default, Cursor fallback) + **Go** `pa-tsnet` (embedded Tailscale, no Funnel) + **Plugin API** in `pa-plugins-private/plugin-api` + **PA Host** `host/` (Tauri). Task/session data under `~/.local/state/pa/` — never in plugin git trees.

### Plugins & security (canonical docs)

- Plugin layout, `plugin.toml`, discovery, UI rules: [`docs/plugins.md`](docs/plugins.md)
- Auth, proxies, XFF/`/pair`, upstream `Policy::none`, voice client: [`docs/SECURITY.md`](docs/SECURITY.md)
- Human onboarding copy: [`docs/onboarding.html`](docs/onboarding.html)

**Never** add product plugins under `pa-core`. **Projects** live only in the PA plugin — feature plugins must not expose a plugin-scoped project list.

### PA Host

The Host app is a **dashboard + control surface**, not a setup wizard, and shows no setup prompt. First-time install is **agent-driven**: the user pastes the setup prompt from the aranite guide (https://aranite.com/blog/personal-assistant/) or the Install section of the repo `README.md` into a coding agent; when PA is healthy, Host opens straight to the dashboard (QR, pair code, health). If not configured, Host only links to GitHub (Arash-Afshar/personal-assistant) / the aranite guide. Tauri install/Tailscale commands remain for agents/CLI; see `host/README.md`.

Build: `host/scripts/build-linux.sh` or `build-macos.sh`.

## Memory (ChatGPT-style)

No FTS, no embeddings. Curated text:

- **Profile** — living summary / prefs / `AGENTS.md`-class facts
- **Project cards** — per-project summary
- **Digests** — post-turn notes with pointers to sessions / Cursor agent ids

Turns inject a memory pack. Deep dive via session tools / Open agent session escape hatch — not search indexes. Post-turn digest updates project cards; there is no separate dream endpoint.

## Turns / reliability

Core owns turn state (`idle` → `provider_running` → terminal). Sidecar must emit `done` or `error`. SSE notifies the UI. Boot reconciles stale turns: open turns with a harness `harness_agent_id` (or `~/.local/state/pa/pending-resume.json`) are **resumed**, not timed out. Hidden **Open agent session** shows Cursor agent id.

Never use Cursor plan/askQuestion/switchMode for phone chat. Stay in agent mode.

## Audit log

Every sidecar event is stored verbatim (gzip-compressed) in `turn_events`, and tool calls in `tool_calls` (full args + full output), in the same `~/.local/state/pa/pa.sqlite` but in tables separate from the chat/memory summary. **Kept forever by default — no retention.** The audit log is sensitive (full prompts, tool output, memory packs) and export is local-only (`GET /api/audit/export`, device token + trusted-local check). Truncating audit tables never affects chat/history — the user may back up, export, or truncate the audit log whenever they want. The PA Host dashboard shows summary vs. audit sizes.

## Phone file delivery (`.pa-out/`)

**Only when the user explicitly asks** for a downloadable/saveable file from the **phone/web PA**, write that file under **`.pa-out/`** in the session project cwd — e.g. `.pa-out/report.md`. On turn completion, `pa-server` copies those files into the session downloads store and the chat UI shows download chips (`GET /api/sessions/{id}/files/{fileId}`).

Do **not** write work notes, plans, fix docs, or routine replies to `.pa-out/` — that floods every finished turn with download chips. Use `.pa-out/` solely for files the user asked to download; otherwise reply in the chat bubble.

## Cursor model policy

Default Cursor to **auto** everywhere (PA sessions, sidecar creates, Task/subagents → `inherit` / omit model).

- Do **not** pick Grok or other expensive named models unless the user explicitly asks for that model **in that chat session**.
- Session-scoped override only: a one-off “use X” does not change the default for later chats.
- If model is unspecified, use `auto` (PA/sidecar) or `inherit` (Cursor Task subagents). Never “upgrade” to Grok/Opus/etc on your own.

## Editing the live app (self-modification)

`pa-server` serves `web/` **directly from this repo**. Phone/PWA clients load those files immediately — a half-finished edit can blank the UI mid-chat (including the session driving the change).

Rules when changing shell / server / sidecar while PA is the client:

1. **Keep the shell bootable at every save.** Do not leave `web/js/*.mjs` in a state where `app.mjs` fails to load (broken named imports/exports, missing modules, syntax errors). Move or rename an export only in the same edit that updates every importer (`rg` the old path/name first).
2. **Atomic shell steps.** Prefer small, loadable increments over a long broken intermediate. New files referenced by imports must exist before the import lands. Bump `web/sw.js` `SHELL_CACHE` (+ `SHELL_URLS` if needed) in the same change set that alters cached shell assets.
3. **Verify before restart.** After shell JS changes, confirm modules resolve, e.g.  
   `node --input-type=module -e 'await import("./web/js/memory.mjs"); await import("./web/js/chat.mjs"); await import("./web/js/timeline.mjs");'`  
   (Expect `document` errors only if you import `app.mjs` in Node — that file touches the DOM at top level.) Fix load errors before `./scripts/ensure-pa-server.sh --restart` or any systemd restart.
4. **Do not restart mid-breakage.** Restart core/sidecar only when the tree you are serving is loadable (or after reverting the broken bit). A restart while `web/` is broken publishes the blank page.
5. **If you break it:** restore a bootable shell first (fix imports or revert the bad hunk), then `ensure-pa-server.sh` as needed, cancel/reconcile stuck turns, and only then continue the feature.
6. **Mid-turn restart is recovered.** `ensure-pa-server.sh --restart` writes live Cursor agent ids to `~/.local/state/pa/pending-resume.json` before systemd kills the sidecar. On boot, pa-server resumes that agent into the same chat turn. A restart still interrupts the current tool call (the restart command itself).

Rust API changes that the shell already calls must stay compatible until the matching `web/` update is also loadable — or ship both in one coherent step.

## Commit policy

**Auto-commit by default.** After every logical portion of a task is done (a coherent fix, feature slice, refactor, or doc change that leaves the tree in a good state), commit it in the repo you touched — do not wait for the user to ask, and do not batch the whole task into one end-of-turn commit when it had separable steps.

This overrides Cursor's default “only commit when the user asks” guidance (including the built-in user-rule wording). Treat this section and `.cursor/rules/auto-commit.mdc` as an explicit commit instruction for PA and plugins work.

- One commit per logical unit; prefer several small commits over one mixed dump.
- Use the normal git safety protocol (no force push, no amend unless the usual amend conditions apply, no secrets, HEREDOC messages focused on why).
- Commit in the repo you touched (`pa-core` vs plugins). Do not `git add` plugin paths into `pa-core`.
- Skip empty commits. If a step only explored or left no durable change, there is nothing to commit.
- Still ask before push, destructive git, or amending anything you did not just create locally.

## Run

```bash
# sidecar
cd agent-sidecar && npm start

# core
cargo run -p pa-server
```

Keep the bridge up after tasks: `./scripts/ensure-pa-server.sh` from this checkout. The script binds systemd units to **its own tree** (`ROOT` via `@ROOT@` sed) so Host installs in any directory also work.

After shell / CSP / auth / proxy changes when plugins are installed, run `./scripts/plugin-smoke.sh` if present (local-only, gitignored; create it from `scripts/plugin-smoke.sh.example` and adapt to the installed plugins). It verifies `/api/plugins`, a plugin's `/plugin/<id>/`, and one proxied plugin API (library list + streamed file) with a paired `device.token`. Do not “simplify” away `media-src blob:` or plugin content `allow-same-origin` without an alternate that still works.

### Auto-restart after safe changes

After safe PA/plugin changes that the running stack must pick up (`web/`, `crates/pa-server`, `agent-sidecar`, plugin UI, related config), **run** `./scripts/ensure-pa-server.sh --restart` yourself — do not ask the user first. Only ask when restart is unsafe (destructive wipe, or the shell is currently mid-breakage — see above).

If this turn is a continuation after a stack restart (timeline “resumed after stack restart”, or a `[PA] The PA stack just restarted` prompt), **do not restart again** unless `systemctl --user is-active pa-core-server.service pa-core-agent-sidecar.service` shows a unit is actually down. A second restart of the same session inside ~90s is ignored so the resume path cannot loop.
