//! Embedded Tailscale (pa-tsnet) status + login helpers for onboarding.
//!
//! PA joins the tailnet as its own node via tsnet — no system Tailscale install
//! and no Funnel. Phones still need the Tailscale app on the same account.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(not(target_os = "linux"))]
use std::process::Stdio;
use std::thread;
use std::time::{Duration, Instant};

const CONTROL_URL: &str = "http://127.0.0.1:8793/status";
const CONTROL_HEALTH: &str = "http://127.0.0.1:8793/health";
const UNIT: &str = "pa-core-tsnet.service";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleStatus {
    pub installed: bool,
    pub backend_state: Option<String>,
    pub dns_name: Option<String>,
    pub ipv4: Option<String>,
    /// Tailnet HTTPS certs capability (MagicDNS name + Running / CapMap).
    pub https_available: bool,
    /// Embedded node is ListenTLS-proxying to PA.
    pub serve_enabled: bool,
    /// Signed in, MagicDNS name, HTTPS, and serving — enough to Start PA.
    pub ready: bool,
    /// Kept for UI “phone download” links (not host install).
    pub download_url: String,
    #[serde(default)]
    pub auth_url: Option<String>,
    #[serde(default)]
    pub public_url: Option<String>,
    #[serde(default)]
    pub needs_login: bool,
    #[serde(default)]
    pub needs_https: bool,
    #[serde(default)]
    pub needs_magic_dns: bool,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub hostname: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TsnetStatusJson {
    #[serde(rename = "ok", default)]
    _ok: Option<bool>,
    installed: Option<bool>,
    running: Option<bool>,
    backend_state: Option<String>,
    dns_name: Option<String>,
    ipv4: Option<String>,
    https_available: Option<bool>,
    serving: Option<bool>,
    ready: Option<bool>,
    auth_url: Option<String>,
    public_url: Option<String>,
    needs_login: Option<bool>,
    needs_https: Option<bool>,
    needs_magic_dns: Option<bool>,
    error: Option<String>,
    hostname: Option<String>,
}

fn phone_download_url() -> String {
    "https://tailscale.com/download".into()
}

fn empty_status() -> TailscaleStatus {
    TailscaleStatus {
        installed: false,
        backend_state: None,
        dns_name: None,
        ipv4: None,
        https_available: false,
        serve_enabled: false,
        ready: false,
        download_url: phone_download_url(),
        auth_url: None,
        public_url: None,
        needs_login: true,
        needs_https: false,
        needs_magic_dns: false,
        error: None,
        hostname: None,
    }
}

fn status_file_path() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".local/state/pa/tsnet-status.json")
}

fn curl_json(url: &str) -> Option<String> {
    let output = Command::new("curl")
        .args(["-fsS", "--max-time", "2", url])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn control_up() -> bool {
    Command::new("curl")
        .args(["-fsS", "--max-time", "1", CONTROL_HEALTH])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn parse_status_blob(blob: &str) -> Option<TailscaleStatus> {
    let j: TsnetStatusJson = serde_json::from_str(blob).ok()?;
    let running = j.running.unwrap_or(false);
    let dns = j
        .dns_name
        .as_deref()
        .map(str::trim)
        .map(|s| s.trim_end_matches('.').to_string())
        .filter(|s| !s.is_empty());
    let https = j.https_available.unwrap_or(false);
    let serving = j.serving.unwrap_or(false);
    let ready = j.ready.unwrap_or(false) || (running && dns.is_some() && https && serving);
    Some(TailscaleStatus {
        installed: j.installed.unwrap_or(true),
        backend_state: j.backend_state,
        dns_name: dns.clone(),
        ipv4: j.ipv4.filter(|s| !s.is_empty()),
        https_available: https,
        serve_enabled: serving,
        ready,
        download_url: phone_download_url(),
        auth_url: j.auth_url.filter(|s| !s.is_empty()),
        public_url: j
            .public_url
            .filter(|s| !s.is_empty())
            .or_else(|| dns.map(|d| format!("https://{d}"))),
        needs_login: j.needs_login.unwrap_or(false),
        needs_https: j.needs_https.unwrap_or(false),
        needs_magic_dns: j.needs_magic_dns.unwrap_or(false),
        error: j.error.filter(|s| !s.is_empty()),
        hostname: j.hostname,
    })
}

/// Placeholder for `AppSnapshot` polling — use `probe()` / dedicated commands when status is needed.
pub fn idle_for_snapshot() -> TailscaleStatus {
    empty_status()
}

pub fn probe() -> TailscaleStatus {
    if let Some(blob) = curl_json(CONTROL_URL) {
        if let Some(st) = parse_status_blob(&blob) {
            return st;
        }
    }
    if let Ok(blob) = fs::read_to_string(status_file_path()) {
        if let Some(st) = parse_status_blob(&blob) {
            return st;
        }
    }
    empty_status()
}

/// Prefer embedded tsnet HTTPS URL; fall back to loopback.
pub fn public_pa_url() -> String {
    let ts = probe();
    if let Some(url) = ts.public_url.filter(|u| !u.is_empty()) {
        return url;
    }
    if let Some(dns) = ts.dns_name.filter(|d| !d.is_empty()) {
        return format!("https://{dns}");
    }
    "http://127.0.0.1:8788".to_string()
}

/// No-op: ListenTLS is owned by pa-tsnet (kept for call-site compatibility).
pub fn enable_serve(_port: u16) -> Result<(), String> {
    let st = probe();
    if st.serve_enabled || st.ready {
        return Ok(());
    }
    if !st.installed && !control_up() {
        return Err("pa-tsnet is not running yet".into());
    }
    Ok(())
}

pub fn serve_reset() {
    // Embedded node owns ListenTLS; nothing to reset on system Tailscale.
}

fn which(bin: &str) -> Option<PathBuf> {
    let output = Command::new("which").arg(bin).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(PathBuf::from(s))
    }
}

fn find_install_dir() -> Option<PathBuf> {
    if let Some(cfg) = crate::state::load_config() {
        let p = PathBuf::from(cfg.install_dir);
        if p.join("scripts/ensure-pa-server.sh").is_file() {
            return Some(p);
        }
    }
    // Dev fallback: host crate lives inside pa-core.
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let core = manifest.join("../..");
    if core.join("scripts/ensure-pa-server.sh").is_file() {
        return core.canonicalize().ok();
    }
    None
}

fn tsnet_bin(install_dir: &Path) -> PathBuf {
    install_dir.join("target/release/pa-tsnet")
}

fn build_tsnet(install_dir: &Path) -> Result<(), String> {
    let bin = tsnet_bin(install_dir);
    let src_main = install_dir.join("tsnet/main.go");
    if !src_main.is_file() {
        return Err(format!("missing {}", src_main.display()));
    }
    let go = which("go").ok_or_else(|| {
        "Go is required to build pa-tsnet (embedded Tailscale). Install Go, then Recheck.".to_string()
    })?;
    if bin.is_file() {
        // Rebuild when sources are newer.
        let bin_mtime = bin.metadata().and_then(|m| m.modified()).ok();
        let src_mtime = src_main.metadata().and_then(|m| m.modified()).ok();
        if let (Some(b), Some(s)) = (bin_mtime, src_mtime) {
            if b >= s {
                return Ok(());
            }
        }
    }
    fs::create_dir_all(install_dir.join("target/release")).map_err(|e| e.to_string())?;
    let out = Command::new(go)
        .args(["build", "-o"])
        .arg(&bin)
        .arg(".")
        .current_dir(install_dir.join("tsnet"))
        .output()
        .map_err(|e| format!("go build pa-tsnet: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "go build pa-tsnet failed: {}",
            String::from_utf8_lossy(&out.stderr)
                .trim()
                .chars()
                .take(400)
                .collect::<String>()
        ));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn install_and_start_unit(install_dir: &Path) -> Result<(), String> {
    let unit_src = install_dir.join("scripts/systemd/pa-tsnet.service");
    if !unit_src.is_file() {
        return Err(format!("missing {}", unit_src.display()));
    }
    let unit_dst = dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".config/systemd/user")
        .join(UNIT);
    if let Some(parent) = unit_dst.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let root = install_dir.display().to_string();
    let body = fs::read_to_string(&unit_src).map_err(|e| e.to_string())?;
    let body = body.replace("@ROOT@", &root);
    fs::write(&unit_dst, body).map_err(|e| e.to_string())?;
    let _ = Command::new("systemctl")
        .args(["--user", "daemon-reload"])
        .output();
    let _ = Command::new("systemctl")
        .args(["--user", "enable", UNIT])
        .output();
    let start = Command::new("systemctl")
        .args(["--user", "restart", UNIT])
        .output()
        .map_err(|e| format!("start {UNIT}: {e}"))?;
    if !start.status.success() {
        return Err(format!(
            "systemctl restart {UNIT} failed: {}",
            String::from_utf8_lossy(&start.stderr)
        ));
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn install_and_start_unit(install_dir: &Path) -> Result<(), String> {
    // macOS / others: run the binary directly in the background if control is down.
    let bin = tsnet_bin(install_dir);
    if control_up() {
        return Ok(());
    }
    Command::new(&bin)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("spawn pa-tsnet: {e}"))?;
    Ok(())
}

/// Build + start embedded pa-tsnet (replaces system Tailscale install).
pub fn ensure_installed() -> Result<TailscaleStatus, String> {
    let dir = find_install_dir().ok_or_else(|| {
        "PA install directory not found — finish the Folder step first.".to_string()
    })?;
    build_tsnet(&dir)?;
    install_and_start_unit(&dir)?;

    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if control_up() {
            return Ok(probe());
        }
        thread::sleep(Duration::from_millis(400));
    }
    let st = probe();
    if st.installed || control_up() {
        Ok(st)
    } else {
        Err("pa-tsnet started but control API is not answering on :8793 yet. Recheck.".into())
    }
}

/// Open the tsnet AuthURL (if any) and wait until the node is Running.
pub fn login_and_wait(mut on_progress: impl FnMut(u8, String)) -> Result<TailscaleStatus, String> {
    let mut st = ensure_installed()?;
    if st.ready || st.backend_state.as_deref() == Some("Running") {
        on_progress(100, "Already signed in".into());
        return Ok(probe());
    }

    on_progress(20, "Starting embedded Tailscale…".into());
    let mut opened = false;
    let deadline = Instant::now() + Duration::from_secs(180);

    while Instant::now() < deadline {
        st = probe();
        if let Some(url) = st.auth_url.clone() {
            if !opened {
                on_progress(50, "Opening browser to sign in…".into());
                if let Ok(safe) = crate::path_safety::allowed_browser_url(&url) {
                    let _ = open::that_detached(safe);
                }
                opened = true;
            }
        }
        if st.backend_state.as_deref() == Some("Running") {
            on_progress(100, "Signed in".into());
            return Ok(st);
        }
        if st.ready {
            on_progress(100, "Ready".into());
            return Ok(st);
        }
        thread::sleep(Duration::from_millis(800));
    }

    let st = probe();
    if st.backend_state.as_deref() == Some("Running") || st.ready {
        Ok(st)
    } else {
        Err(
            "Timed out waiting for Tailscale sign-in. Finish in the browser, then Recheck.".into(),
        )
    }
}
