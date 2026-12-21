# pa-agent-sidecar

Localhost Node sidecar for the PA Rust core. Owns live agent handles — **Pi** (`pi --mode rpc`), **Claude Code** (official `@anthropic-ai/claude-agent-sdk`), and **Codex** (`codex app-server` JSON-RPC), with sticky **Cursor** / Grok Build (`@cursor/sdk`) fallback when the primary provider is unavailable or hits account-level errors — and streams turn events as NDJSON. The core owns product state, sessions persistence, and the phone/web UI.

## Claude Code and Codex connectors follow t3code — do not "simplify" them

The Claude Code and Codex connectors in this sidecar deliberately follow
the integration patterns of **t3code** (https://github.com/pingdotgg/t3code):
Claude Code through the official `@anthropic-ai/claude-agent-sdk`
(`query()` with `canUseTool`, `includePartialMessages`, and
`options.resume`), and Codex through the `codex app-server` JSON-RPC
protocol (`initialize` / `thread/start` / `thread/resume` /
`turn/start`, `approvalPolicy: "on-request"` +
`approvalsReviewer: "auto_review"` + `workspaceWrite` sandbox).

Grok Build follows the same rule: it is driven through the official
`@cursor/sdk` (`Agent.create` / `Agent.resume`) under the provider id
`cursor`, with browser sign-in or `CURSOR_API_KEY` — no `agent` /
`cursor-agent` CLI subprocesses. (The two deliberate PA deviations,
the SDK sandbox being disabled and `settingSources: []` — are
documented in `src/providers/cursor.mjs`.)

This is not an aesthetic choice. Each vendor exposes a supported
harness channel, and driving the interactive/one-shot CLI surfaces
from a third-party harness instead (`claude -p --permission-mode
bypassPermissions`, `codex exec`) is exactly the usage pattern that
gets user accounts flagged or banned. If you are tempted to replace
either connector with a hand-rolled subprocess runner, stop: match
t3code's pattern instead, and keep `bypassPermissions` /
`allowDangerouslySkipPermissions` out of the Claude options and
`codex exec` out of the Codex provider. `PA_CLAUDE_BIN` /
`PA_CODEX_BIN` override the binary path; everything else about the
protocol is fixed by the vendors.

Plugins and other local services must talk to this sidecar (via Rust crate `pa-agent-client` or this HTTP API) — not by shelling out to `grok` / `agent` / `cursor-agent`.

Default bind: `http://127.0.0.1:8791`

## Start

```bash
cd agent-sidecar
npm install
npm start
# or: PA_AGENT_PORT=8791 node src/server.mjs
```

Auth: Grok Build browser sign-in with a paid subscription (`POST /v1/auth/cursor/login` → open `loginUrl` → `POST /v1/auth/cursor/wait`). Optional `CURSOR_API_KEY` override (official SDK/CLI env name).

## Provider fallback (Pi → Cursor)

New PA sessions default to the configured `default_agent` in
`~/.config/pa/config.toml` (`pa-server` passes it through; the sidecar
resolves it the same way), falling back to **Pi** only when no
`default_agent` is set. When Pi is not installed/available, or
Pi fails with an account-level error (quota, billing, …) **before any
assistant output has streamed**, the sidecar retries on the fallback provider
(default **cursor** / Grok Build via `@cursor/sdk`). Fallback is **sticky per PA
session** for the life of the sidecar process.

- `PA_FALLBACK_PROVIDER` — fallback provider id (default `cursor`; set to empty
  string to disable fallback entirely).
- `PA_PI_BIN` — override the `pi` binary path (default: `pi` on PATH).
- Only the configured primary (`pi` by default) degrades; a session explicitly
  created on another provider is untouched. Non-account errors (bugs, ENOENT,
  network) are never hidden behind a fallback.
- Pi models: only `pi:`-prefixed model ids are forwarded to the CLI
  (`pi:default` = whatever model `~/.pi` is configured with). `cursor:*` /
  `auto` ids are dropped so Pi uses its configured default.
- Cursor auth: Grok Build browser sign-in or `CURSOR_API_KEY` when the chat is
  on the fallback provider.

## HTTP surface

| Method | Path | Notes |
|--------|------|--------|
| GET | `/health` | `{ ok, service }` |
| GET | `/v1/providers` | Registered providers: `pi`, `claude`, `codex`, `cursor` (Grok Build) |
| GET | `/v1/models` | Models per available provider |
| GET/POST | `/v1/auth/cursor`… | `login`, `wait`, `cancel`, `logout` |
| POST | `/v1/sessions` | `{ sessionId, cwd, provider, model, resumeId? }` → `{ agentId }` |
| POST | `/v1/sessions/:id/turns` | `{ text, turnId, memoryPack? }` → NDJSON stream |
| POST | `/v1/sessions/:id/cancel` | Cancel in-flight Cursor runs |
| DELETE | `/v1/sessions/:id` | Release agent handle |
| GET | `/v1/sessions/:id/agent` | Meta including `agentId` + `provider` (Open-in-agent) |
| GET | `/v1/turns/busy` | `{ turns: [{ sessionId, turnId, agentId, busySince }], sessionIds }` |

### Turn stream events

Every event includes `turnId`. A turn always ends with `done` or `error`.

- `started` — turn began (`provider`, `model`, `agentId`, …)
- `thinking` — thinking / tool progress
- `message` — assistant text delta
- `ping` — heartbeat every 15s during long turns (`PA_AGENT_HEARTBEAT_MS`)
- `done` — terminal success
- `error` — terminal failure

Phone downloadable files: **only when the user explicitly asks** for a saveable file, agents write it under `{cwd}/.pa-out/`; `pa-server` harvests those on `done` and the web UI shows download chips. The turn prompt includes a short `.pa-out/` hint that forbids dumping notes/plans there by default.

## Adding a provider

1. Create `src/providers/<id>.mjs` exporting a registry object (stubs live in `stubs.mjs`):

```js
export default {
  id: "claude",
  label: "Claude Code",
  available: true,       // false keeps it listed as a stub
  kind: "acp",           // sdk | acp | …
  auth: "subscription",  // optional
  async listModels() {
    return [{ id: "claude:default", provider: "claude", model: "default", label: "Claude" }];
  },
  async create({ cwd, model, resumeId }) {
    // return a handle: { kind, provider, cwd, model, agentId, … }
  },
  async sendTurn(handle, { text, onEvent }) {
    // call onEvent with intermediate events:
    //   { type: "text-delta", text }, { type: "thinking-delta", text },
    //   { type: "done", result }  — required terminal
    // Cursor-shaped intermediates are mapped to stream protocol automatically.
  },
  async cancel(handle) { /* stop active turn */ },
  async close(handle) { /* dispose */ },
};
```

2. Register it in `src/providers/index.mjs`:

```js
import claude from "./claude.mjs";
registerProvider(claude.id, claude);
```

Or call `registerProvider(id, impl)` at startup from another module.

3. Stubs live in `stubs.mjs` (`{ id, available: false, label }`) so the core can list them before they are wired.

`src/providers/pi.mjs` is the default provider: Pi's RPC JSONL over a subprocess
(stdout reserved for JSONL, diagnostics on stderr), same intermediate event
vocabulary (`text-delta` / `thinking-delta` / `tool-*` / `error`), resolves on
`agent_settled`. Cursor (`src/providers/cursor.mjs`) is the fallback
reference: agent mode, no plan/AskQuestion IDE tools, paginate local runs when
clearing busy state.

## Fallback behaviour in detail

1. `createSession` (default `provider: "pi"`) — if Pi is unavailable or
   `create()` throws an account-level error, the session is created on the
   fallback instead and the response includes `fellBackFrom` + `fallbackReason`.
2. `runSessionTurn` — if the primary provider's `sendTurn()` throws an
   account-level error **before any `message`/`tool` event was emitted**, the
   sidecar emits a `thinking` notice, recreates the session on the fallback,
   and resends the same prompt once. If the fallback also fails, the combined
   error surfaces.
3. After content has streamed, errors always propagate — no silent retry.

Config: `PA_FALLBACK_PROVIDER` (default `cursor`), `PA_PI_BIN` (default `pi`).

## Tests

```bash
npm test
```
