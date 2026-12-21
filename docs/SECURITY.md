# PA security model (pa-core)

PA is a **single-user, self-hosted** personal assistant. Threat model: protect your data on a machine you control from casual network attackers and from **untrusted plugin code** running in the browser — not multi-tenant isolation.

## Device auth

- The phone/PWA and browser must **pair once** with the host (`/pair` on loopback only). Pairing and `localhost_open` require a loopback TCP peer **and** that every `X-Forwarded-For` hop (if any) is loopback — a client cannot spoof `X-Forwarded-For: 127.0.0.1` through tsnet, which appends the real client after any supplied prefix.
- After pairing, the device token is stored in **localStorage** (API `Authorization: Bearer`) and mirrored in an **HttpOnly** cookie (`POST /api/auth/cookie`) so navigations and module loads can authenticate.
- `/api/*` and `/plugin/*` require a valid device token unless `localhost_open` is enabled (discouraged for remote access).
- The sidecar listens on **127.0.0.1** only and uses a separate bearer token; it is not exposed to the phone directly. Default agent provider is **pi** (sticky **Cursor** fallback via sidecar registration order).

## Core shell (same origin)

- The PWA shell is served from `web/` with a modest **Content-Security-Policy** on static shell assets only (not on `/plugin/*` plugin pages). CSP allows `media-src 'self' blob:` so plugins can play cached `blob:` media.
- Chat markdown is fully sanitized: the renderer escapes all source text first and emits only its own generated tags, then `formatMessageBody` runs a final allowlist pass (`sanitizeHtml` in `web/js/util.mjs`) that drops unknown tags, strips every non-allowlisted attribute, and re-validates all `href`s through `safeHttpHref`. Composer previews go through `safePreviewSrc`.
- Plugin UI must not live under `pa-core/web/js/`; feature plugins ship from plugin repos.
- In-shell plugins that embed their own `static_root` site in an iframe (e.g. a plugin's lessons/media site) may use `allow-same-origin` when that tree is the user's trusted media; opaque-origin sandbox breaks relative assets. Untrusted third-party HTML must not get `allow-same-origin` on the PA origin.

## Audit log

`pa.sqlite` holds a gzip-compressed audit log (`turn_events` + `tool_calls`) of **everything** the agent sees and does: verbatim sidecar events, full tool arguments and outputs, and the memory pack injected per turn. Treat it as the most sensitive data PA stores — it can contain secrets, file contents, and command output. It is kept forever by default (no retention), is stored separately from the chat/memory summary, and truncating it never affects the app.

Access is deliberately tight:

- `GET /api/audit/stats` and `GET /api/turns/{id}/audit` require a device token (normal auth middleware).
- `GET /api/audit/export` additionally requires a trusted-local request (loopback TCP peer and no non-loopback `X-Forwarded-For`) — the full transcript is never downloadable over the tailnet.
- The PA Host shows summary vs. audit sizes so growth is visible; export/truncate locally whenever you like (e.g. after backing up `pa.sqlite`).

## Plugins (`shell_module`)

- Plugins may set `ui.shell_module` so the shell **dynamically imports** `/plugin/<id>/….mjs` and mounts it **same-origin** with full access to the paired session (same cookies, `fetch` to `/api/*`).
- Treat every installed plugin as **trusted code** with the same authority as the core shell for that origin. Only install plugins from sources you trust.

## Plugin HTTP backends

- `backend.kind = "http"` reverse-proxies an upstream app under `/plugin/<id>/`.
- URLs are validated at **discover/load** and **again on each proxied request** for both the manifest base and the **fully built** upstream URL (`validate_backend_url`), including DNS resolution to block private/metadata targets unless `backend.allow_private = true`. Paths/queries containing `@` are rejected so userinfo smuggling cannot rewrite the host.
- Metadata and cloud credential endpoints are always rejected.
- The plugin reverse proxy uses a reqwest client with **`redirect::Policy::none()`** — redirects are not followed, so a public upstream cannot bounce the proxy to link-local metadata or private IPs. Backends should not rely on HTTP redirects through PA. (Voice `POST /api/transcribe` is handled locally by pa-server — no upstream hop.)
- **Set-Cookie**, **Set-Cookie2**, **Clear-Site-Data**, **Location**, and **Refresh** from upstream are **stripped** (plugin HTTP backends and plugin-api proxy) so a plugin backend cannot plant cookies on the PA origin or bounce the browser via open redirects.
- Plugin HTTP reverse-proxy under `/plugin/<id>/` is **GET-only** today (static-style asset fetch).

## Static plugin roots

- `static_root` and agent `default_cwd` must stay under `$HOME` and off a shared **sensitive** prefix list (SSH keys, cloud creds, browser profiles, PA state, etc.) — source of truth: `crates/pa-plugin-api/sensitive_home_segments.json` (Rust + sidecar contract tests). Invalid values fail **plugin discover**. Paths are re-checked when files are served.

## Agent working directories

- `pa-server` and the agent sidecar both reject session cwds that point at sensitive home trees or outside `$HOME` (with PA checkout exception), before spawning Pi/Cursor. Shared validators live in `pa-plugin-api`.

## Service worker

- The shell SW precaches core assets only. **`/plugin/*` is never written** to the runtime shell cache (plugin UI always goes to the network when online).

## pa-tsnet control API

- Loopback control (`127.0.0.1:8793` by default) exposes Tailscale **AuthURL** and node status for PA Host. Non-loopback `--control` / `PA_TSNET_CONTROL` binds are refused unless `PA_ALLOW_REMOTE_BIND=1` (same escape hatch as `pa-server`).

## Verification

After changing shell CSP, pairing/XFF, or plugin proxies on a machine with plugins, run `./scripts/plugin-smoke.sh` — a local-only script (gitignored, not shipped runnable; copy `scripts/plugin-smoke.sh.example` and adapt it to your plugins). It checks `/api/plugins`, a plugin's `/plugin/<id>/`, and one proxied plugin API (e.g. a library list and a streamed file) with a paired `device.token`.

## Intentional gaps

- **No CSP on plugin HTML/JS** under `/plugin/*` — plugins may use inline scripts; compromising a plugin remains a same-origin trust break.
- **DNS rebinding** on LAN `allow_private` upstreams is mitigated by resolution checks but not eliminated for exotic resolver behavior.
- **Supply chain** for plugin git checkouts and npm/Cursor tooling is out of scope for core hardening.

See also [plugins.md](./plugins.md) for manifest rules and [host/README.md](../host/README.md) for the desktop control surface.
