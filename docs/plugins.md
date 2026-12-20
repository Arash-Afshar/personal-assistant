# Plugins

## Where to put them

| Intent | Directory |
|--------|-----------|
| Default / personal | `~/repos/pa-plugins-private/<id>/` |
| Open source (only when explicitly publishing a plugin) | `~/repos/pa-plugins-public/<id>/` |

Runtime data stays in `~/.local/state/pa/` (never in the plugin git trees).

## Manifest

`plugin.toml` with `api_version = 1`:

```toml
id = "example"
name = "Example"
version = "0.1.0"
api_version = 1

[ui]
entry = "web/index.html"
tile_symbol = "◆"
tile_subtitle = "One line"
# Optional: in-shell mount (PA imports /plugin/<id>/<shell_module>)
shell_module = "example.mjs"
style = "style.css"

[agent]
default_cwd = "/home/YOU/repos/something"
area = "example"

[backend]
kind = "static" # or "http"
# api_prefixes = ["example"]  # → pa-server proxies /api/example/* to plugin-api
# static_root = "/absolute/path"  # optional large media tree under $HOME
# url = "http://192.0.2.10:8090"  # required when kind = "http"
# allow_private = true            # required for loopback / LAN upstreams
```

## Static plugins

`backend.kind = "static"` serves `web/` (or `backend.static_root` if set). Use absolute `static_root` under your home directory when a plugin’s media tree should stay outside the plugin git checkout. Leaf symlinks inside that tree may point at other files under `$HOME` (not sensitive paths like `~/.ssh` / `~/.config`); use that for large media beside the site root.

`static_root` and non-empty `agent.default_cwd` are validated at **plugin discover** (must stay under `$HOME` and off the shared sensitive-prefix list in `crates/pa-plugin-api/sensitive_home_segments.json`). Invalid manifests fail to load.

When `static_root` is set, shell modules under the plugin’s own `web/` still resolve (content root first, then plugin `web/` fallback).

If an in-shell plugin embeds its own `static_root` site in an iframe, that iframe may need `allow-same-origin` for relative assets — only for **trusted** user media trees. See [SECURITY.md](./SECURITY.md).

## HTTP (reverse-proxy) plugins

`backend.kind = "http"` with `backend.url` reverse-proxies a running HTTP service under `/plugin/<id>/` (**GET only** today). Only `http`/`https` URLs are accepted. Loopback, link-local, and private LAN targets require `backend.allow_private = true`. Cloud metadata addresses are always rejected. Upstream redirects are not followed, and `Location` / `Set-Cookie` response headers are stripped — see [SECURITY.md](./SECURITY.md).

The upstream’s remaining path + query are forwarded, and `Range` / `Accept` / `Content-Type` headers pass through so video seeking works. **The upstream app must use relative (not root-absolute) paths.** Redirects, cookies, and per-request URL validation: [SECURITY.md](./SECURITY.md).

`/plugin/*` requires the same device auth as `/api/*`.

## Shell-mounted feature plugins

Set `ui.shell_module` (and usually `ui.style`). The PA shell dynamically imports `/plugin/<id>/…` and calls `mount` / `unmount`, or legacy `mountExample` / `unmountExample` exports. Do not put product plugin UI under `pa-core/web/js/`.

**Trust:** shell modules run same-origin with device auth — only install plugins you trust. See [SECURITY.md](./SECURITY.md). Prefer generic `mount` / `unmount` / `cachedBadgeCount` exports; legacy `mountTodos`-style names still work.

Declare `backend.api_prefixes` for any JSON APIs the plugin expects pa-server to forward to plugin-api (e.g. `["example"]` for `/api/example/…`).

### Regression

When changing pa-core shell CSP, auth, or proxies on a machine with plugins installed:

```bash
./scripts/ensure-pa-server.sh --restart
./scripts/plugin-smoke.sh
```

`plugin-smoke.sh` is local-only (gitignored, not shipped runnable): copy `scripts/plugin-smoke.sh.example` to `scripts/plugin-smoke.sh` and adapt it to your plugins. It checks `/api/plugins`, a plugin's `/plugin/<id>/`, and one proxied plugin API (e.g. a library list and a streamed file) with a paired `device.token`.

## Capabilities (future)

Native backends and capability gates (`fs`, `net`, `memory`, `agent`) will extend this contract. v1 supports static UI, HTTP reverse-proxy backends, shell modules, and plugin-api path prefixes.

## SQLite naming (core)

Chat turns store the sidecar’s resume handle in column `harness_agent_id` (provider-neutral: Pi session files and Cursor agent ids alike).
