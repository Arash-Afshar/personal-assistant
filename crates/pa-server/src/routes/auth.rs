use crate::state::AppState;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::net::{IpAddr, SocketAddr};

const DEVICE_COOKIE: &str = "pa_token";
const DEVICE_COOKIE_MAX_AGE: i64 = 60 * 60 * 24 * 400;

/// TCP peer from the accepted socket — never from client-controlled headers.
pub fn peer_ip(req: &Request) -> Option<IpAddr> {
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|addr| addr.0.ip())
}

/// All `X-Forwarded-For` hops, left-to-right. Empty / unparseable hops are kept
/// as `None` so a forged prefix cannot hide a later non-loopback client.
fn forwarded_client_ips(req: &Request) -> Vec<Option<IpAddr>> {
    let Some(xff) = req
        .headers()
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
    else {
        return Vec::new();
    };
    xff.split(',')
        .map(|part| {
            let part = part.trim();
            if part.is_empty() {
                None
            } else {
                part.parse::<IpAddr>().ok()
            }
        })
        .collect()
}

/// True local client: TCP peer is loopback, and every `X-Forwarded-For` hop
/// (if any) must also be loopback. Used for `/pair` and the optional
/// `localhost_open` API bypass so Tailscale/tsnet remotes never receive the
/// device token or skip bearer auth.
///
/// tsnet appends the real client after any client-supplied XFF, so checking
/// only the first hop would allow `X-Forwarded-For: 127.0.0.1` from the
/// tailnet. Requiring **all** hops to be loopback closes that bypass.
pub fn is_trusted_local_open(req: &Request) -> bool {
    is_trusted_local_open_ips(peer_ip(req), &forwarded_client_ips(req))
}

fn is_trusted_local_open_ips(peer: Option<IpAddr>, forwarded: &[Option<IpAddr>]) -> bool {
    match peer {
        Some(ip) if ip.is_loopback() => {
            if forwarded.is_empty() {
                return true;
            }
            forwarded.iter().all(|hop| matches!(hop, Some(fwd) if fwd.is_loopback()))
        }
        _ => false,
    }
}

fn cookie_token(headers: &HeaderMap) -> String {
    let raw = headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    for part in raw.split(';') {
        let part = part.trim();
        if let Some(value) = part.strip_prefix("pa_token=") {
            return percent_decode(value);
        }
    }
    String::new()
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub async fn auth_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let path = req.uri().path().to_string();
    // Public: health, static shell assets. `/plugin/*` and `/api/*` require auth
    // (except pair + cookie clear below).
    if path == "/api/health"
        || (!path.starts_with("/api/") && !path.starts_with("/plugin/") && path != "/pair")
    {
        return Ok(next.run(req).await);
    }
    // Sign-out may clear the cookie after localStorage is already gone.
    if path == "/api/auth/cookie" && req.method() == axum::http::Method::DELETE {
        return Ok(next.run(req).await);
    }
    if path == "/pair" || path == "/api/pair" {
        // Require a true local client — reject tsnet/Serve peers that appear as
        // loopback TCP but carry a non-loopback X-Forwarded-For.
        if is_trusted_local_open(&req) {
            return Ok(next.run(req).await);
        }
        return Err(StatusCode::FORBIDDEN);
    }
    if state.config.localhost_open && is_trusted_local_open(&req) {
        return Ok(next.run(req).await);
    }
    let auth = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let bearer = auth
        .strip_prefix("Bearer ")
        .unwrap_or("")
        .trim()
        .to_string();
    let cookie = cookie_token(req.headers());
    let provided = if !bearer.is_empty() { bearer } else { cookie };
    if state.accepted_tokens.contains(&provided) {
        Ok(next.run(req).await)
    } else {
        Err(StatusCode::UNAUTHORIZED)
    }
}

pub async fn health(State(state): State<AppState>) -> Json<Value> {
    let sidecar = state.sidecar.health().await;
    let plugin_health_url = format!(
        "{}/health",
        state.config.plugin_api_url.trim_end_matches('/')
    );
    let plugin_api = crate::proxy::upstream_proxy_client()
        .get(&plugin_health_url)
        .send()
        .await
        .map(|r| {
            let status = r.status();
            status.is_success() && !status.is_redirection()
        })
        .unwrap_or(false);
    Json(json!({
        "ok": true,
        "service": "pa-server",
        "sidecar": sidecar,
        "pluginApi": plugin_api,
        "sidecarDown": !sidecar,
        "voiceEnabled": state.config.voice_enabled,
        // `voiceEnabled` is only the config flag; transcription also needs
        // the voice-stt CLI, ffmpeg and the Parakeet model installed
        // (opt-in: scripts/install-voice.sh / PA Host). Surface both so
        // the shell can tell "voice off" from "voice on but not installed".
        "voiceReady": state.config.voice_enabled
            && crate::voice::status(&state.config.state_dir).ready,
    }))
}

fn bearer_token(headers: &HeaderMap) -> String {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    auth.strip_prefix("Bearer ")
        .unwrap_or("")
        .trim()
        .to_string()
}

fn request_is_https(headers: &HeaderMap) -> bool {
    if headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|p| p.eq_ignore_ascii_case("https"))
    {
        return true;
    }
    // pa-tsnet serves phone clients over HTTPS MagicDNS even if the hop to
    // pa-server is plain HTTP — always mark those cookies Secure so Safari and
    // the Home Screen PWA keep the session.
    headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|host| {
            let host = host.split(':').next().unwrap_or(host);
            host.ends_with(".ts.net")
        })
}

fn device_cookie_header(token: &str, secure: bool, clear: bool) -> HeaderValue {
    let mut parts = if clear {
        format!("{DEVICE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax")
    } else {
        format!(
            "{DEVICE_COOKIE}={token}; Path=/; Max-Age={DEVICE_COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax"
        )
    };
    if secure {
        parts.push_str("; Secure");
    }
    HeaderValue::from_str(&parts).unwrap_or_else(|_| HeaderValue::from_static("pa_token=; Max-Age=0"))
}

/// Set HttpOnly device cookie after the client authenticates with Bearer (pairing).
pub async fn issue_device_cookie(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    let token = bearer_token(&headers);
    if token.is_empty() || !state.accepted_tokens.contains(&token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let secure = request_is_https(&headers);
    let mut res = Json(json!({ "ok": true })).into_response();
    res.headers_mut()
        .insert(header::SET_COOKIE, device_cookie_header(&token, secure, false));
    res
}

/// Clear the HttpOnly device cookie (sign-out).
pub async fn clear_device_cookie(headers: HeaderMap) -> Response {
    let secure = request_is_https(&headers);
    let mut res = Json(json!({ "ok": true })).into_response();
    res.headers_mut()
        .insert(header::SET_COOKIE, device_cookie_header("", secure, true));
    res
}

/// URL phones should use after pairing. Prefer HTTPS MagicDNS over loopback http.
fn public_pair_url(port: u16) -> String {
    let env_url = std::env::var("PA_PUBLIC_URL").ok();
    resolve_public_pair_url(env_url.as_deref(), tailscale_dns_name().as_deref(), port)
}

fn resolve_public_pair_url(env_url: Option<&str>, dns: Option<&str>, port: u16) -> String {
    if let Some(url) = env_url
        .map(str::trim)
        .map(|s| s.trim_end_matches('/'))
        .filter(|s| !s.is_empty())
    {
        return url.to_string();
    }
    if let Some(dns) = dns
        .map(str::trim)
        .map(|s| s.trim_end_matches('.'))
        .filter(|s| !s.is_empty())
    {
        return format!("https://{dns}");
    }
    format!("http://127.0.0.1:{port}")
}

fn tailscale_dns_name() -> Option<String> {
    // Prefer embedded pa-tsnet (Rex-style) over a system `tailscale` CLI.
    if let Some(dns) = tsnet_dns_name() {
        return Some(dns);
    }
    system_tailscale_dns_name()
}

fn tsnet_dns_name() -> Option<String> {
    if let Ok(output) = std::process::Command::new("curl")
        .args([
            "-fsS",
            "--max-time",
            "1",
            "http://127.0.0.1:8793/status",
        ])
        .output()
    {
        if output.status.success() {
            if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&output.stdout) {
                if let Some(dns) = dns_from_tsnet_json(&value) {
                    return Some(dns);
                }
            }
        }
    }
    let path = tsnet_status_path()?;
    let blob = std::fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&blob).ok()?;
    dns_from_tsnet_json(&value)
}

fn tsnet_status_path() -> Option<std::path::PathBuf> {
    if let Ok(xdg) = std::env::var("XDG_STATE_HOME") {
        let p = std::path::PathBuf::from(xdg).join("pa/tsnet-status.json");
        if p.is_file() {
            return Some(p);
        }
    }
    let home = std::env::var("HOME").ok()?;
    Some(std::path::PathBuf::from(home).join(".local/state/pa/tsnet-status.json"))
}

fn dns_from_tsnet_json(value: &serde_json::Value) -> Option<String> {
    let dns = value
        .get("dnsName")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .map(|s| s.trim_end_matches('.'))
        .filter(|s| !s.is_empty())?;
    Some(dns.to_string())
}

fn system_tailscale_dns_name() -> Option<String> {
    let output = std::process::Command::new("tailscale")
        .args(["status", "--json"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let dns = value
        .get("Self")?
        .get("DNSName")?
        .as_str()?
        .trim()
        .trim_end_matches('.');
    if dns.is_empty() {
        None
    } else {
        Some(dns.to_string())
    }
}

pub async fn pair_json(State(state): State<AppState>) -> Json<Value> {
    let phone_url = public_pair_url(state.config.port);
    let scan_url = phone_pair_scan_url(&phone_url, &state.device_token);
    let qr_svg = pair_qr_svg(&scan_url);
    Json(json!({
        "token": *state.device_token,
        "url": phone_url,
        "scanUrl": scan_url,
        "qrSvg": qr_svg,
    }))
}

/// HTTPS MagicDNS URL with `#pair=<token>` for phone camera / QR scan.
fn phone_pair_scan_url(base: &str, token: &str) -> String {
    let base = base.trim_end_matches('/');
    format!("{base}/#pair={token}")
}

fn pair_qr_svg(scan_url: &str) -> Option<String> {
    let code = qrcode::QrCode::new(scan_url.as_bytes()).ok()?;
    Some(
        code.render::<qrcode::render::svg::Color>()
            .min_dimensions(280, 280)
            .dark_color(qrcode::render::svg::Color("#04140c"))
            .light_color(qrcode::render::svg::Color("#f4fff8"))
            .build(),
    )
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub async fn pair_page(State(state): State<AppState>) -> impl IntoResponse {
    let phone_url = public_pair_url(state.config.port);
    let token = state.device_token.as_str();
    let scan_url = phone_pair_scan_url(&phone_url, token);
    let qr = pair_qr_svg(&scan_url).unwrap_or_else(|| {
        "<p class=\"muted\">QR unavailable — copy the scan URL below.</p>".into()
    });
    let body = format!(
        r#"<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PA pair</title>
<style>
  :root {{
    color-scheme: dark;
    --bg: #0e1518;
    --fg: #e8efeb;
    --muted: #8a9a94;
    --accent: #2bb673;
    --card: #142022;
    --line: #243238;
    font-family: "IBM Plex Sans", "Segoe UI", system-ui, sans-serif;
  }}
  body {{
    margin: 0;
    min-height: 100dvh;
    background:
      radial-gradient(900px 420px at 110% -8%, color-mix(in srgb, var(--accent) 16%, transparent), transparent 55%),
      var(--bg);
    color: var(--fg);
  }}
  main {{
    max-width: 28rem;
    margin: 0 auto;
    padding: 2rem 1.25rem 3rem;
  }}
  h1 {{ margin: 0 0 0.35rem; font-size: 1.6rem; letter-spacing: -0.02em; }}
  .lede {{ color: var(--muted); margin: 0 0 1.25rem; line-height: 1.45; }}
  .qr {{
    display: grid;
    place-items: center;
    padding: 1rem;
    border-radius: 16px;
    background: var(--card);
    border: 1px solid var(--line);
    margin: 0 0 1.25rem;
  }}
  .qr svg {{ width: min(280px, 70vw); height: auto; border-radius: 8px; }}
  label {{ display: block; font-size: 0.75rem; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); margin: 0 0 0.35rem; }}
  code, pre {{
    display: block;
    white-space: pre-wrap;
    word-break: break-all;
    background: #0a1012;
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 0.75rem 0.85rem;
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 0.82rem;
    margin: 0 0 1rem;
  }}
  .warn {{ color: #e0a84a; font-size: 0.92rem; line-height: 1.4; }}
</style>
<main>
  <h1>PA pair</h1>
  <p class="lede">Scan with your phone (Tailscale on the same account). Opens PA and pairs in one step.</p>
  <div class="qr">{qr}</div>
  <label>Scan URL</label>
  <code>{scan}</code>
  <label>Phone base URL</label>
  <code>{phone}</code>
  <label>Device token</label>
  <code>{token}</code>
  <p class="warn">Open this page only on the PA host at <code style="display:inline;padding:0.1em 0.35em">http://127.0.0.1:8788/pair</code> — never over Tailscale.</p>
</main>
"#,
        qr = qr,
        scan = html_escape(&scan_url),
        phone = html_escape(&phone_url),
        token = html_escape(token),
    );
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        body,
    )
}

#[cfg(test)]
mod tests {
    use super::{is_trusted_local_open_ips, resolve_public_pair_url};
    use std::net::IpAddr;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn pair_url_prefers_env_then_https_dns_then_loopback() {
        assert_eq!(
            resolve_public_pair_url(Some("https://pa.example.ts.net/"), Some("ignored"), 8788),
            "https://pa.example.ts.net"
        );
        assert_eq!(
            resolve_public_pair_url(None, Some("pa-host.tail.ts.net."), 8788),
            "https://pa-host.tail.ts.net"
        );
        assert_eq!(
            resolve_public_pair_url(None, None, 8788),
            "http://127.0.0.1:8788"
        );
    }

    #[test]
    fn direct_loopback_allows_local_open() {
        assert!(is_trusted_local_open_ips(Some(ip("127.0.0.1")), &[]));
        assert!(is_trusted_local_open_ips(Some(ip("::1")), &[]));
    }

    #[test]
    fn xff_alone_cannot_grant_local_open() {
        assert!(!is_trusted_local_open_ips(
            Some(ip("100.64.1.2")),
            &[Some(ip("127.0.0.1"))]
        ));
        assert!(!is_trusted_local_open_ips(None, &[Some(ip("127.0.0.1"))]));
    }

    #[test]
    fn serve_remote_xff_blocks_local_open_bypass() {
        assert!(!is_trusted_local_open_ips(
            Some(ip("127.0.0.1")),
            &[Some(ip("100.64.1.2"))]
        ));
    }

    #[test]
    fn loopback_peer_with_loopback_xff_allows_local_open() {
        assert!(is_trusted_local_open_ips(
            Some(ip("127.0.0.1")),
            &[Some(ip("127.0.0.1"))]
        ));
    }

    #[test]
    fn tsnet_style_forwarded_client_cannot_pair() {
        // pa-tsnet terminates TLS locally (peer 127.0.0.1) but sets XFF to the
        // tailnet client — pairing must refuse that combination.
        assert!(!is_trusted_local_open_ips(
            Some(ip("127.0.0.1")),
            &[Some(ip("100.64.1.2"))]
        ));
    }

    #[test]
    fn spoofed_loopback_xff_prefix_cannot_pair_via_tsnet() {
        // Client sends XFF: 127.0.0.1; tsnet appends the real tailnet client.
        // Checking only the first hop would wrongly allow pairing.
        assert!(!is_trusted_local_open_ips(
            Some(ip("127.0.0.1")),
            &[Some(ip("127.0.0.1")), Some(ip("100.64.1.2"))]
        ));
        assert!(!is_trusted_local_open_ips(
            Some(ip("127.0.0.1")),
            &[Some(ip("127.0.0.1")), None]
        ));
    }

    #[test]
    fn phone_scan_url_embeds_fragment_token() {
        assert_eq!(
            super::phone_pair_scan_url("https://pa.example.ts.net", "tok-123"),
            "https://pa.example.ts.net/#pair=tok-123"
        );
    }
}
