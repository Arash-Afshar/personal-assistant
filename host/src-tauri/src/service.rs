//! Start / stop / status / uninstall for the PA Core stack (Linux systemd + macOS launchd).

use crate::state::{self, HostConfig};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::process::Command;
use std::thread;
use std::time::Duration;

#[cfg(target_os = "macos")]
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub running: bool,
    pub health_ok: bool,
    pub units: Vec<UnitStatus>,
    pub errors: Vec<String>,
    pub public_url: String,
    pub local_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitStatus {
    pub name: String,
    pub active: String,
}

const LINUX_UNITS: &[&str] = &[
    "pa-core-server.service",
    "pa-core-agent-sidecar.service",
    "pa-plugin-api.service",
    "pa-core-tsnet.service",
];

pub fn local_url() -> String {
    "http://127.0.0.1:8788".to_string()
}

fn curl_health() -> bool {
    Command::new("curl")
        .args([
            "-fsS",
            "--max-time",
            "2",
            "http://127.0.0.1:8788/api/health",
        ])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn unit_active(name: &str) -> String {
    let output = Command::new("systemctl")
        .args(["--user", "is-active", name])
        .output();
    match output {
        Ok(o) => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        Err(_) => "unknown".into(),
    }
}

#[cfg(target_os = "linux")]
fn unit_journal_errors(name: &str) -> Vec<String> {
    let output = Command::new("journalctl")
        .args([
            "--user",
            "-u",
            name,
            "-n",
            "30",
            "--no-pager",
            "-p",
            "err",
        ])
        .output();
    match output {
        Ok(o) if o.status.success() => {
            let text = String::from_utf8_lossy(&o.stdout);
            text.lines()
                .filter(|l| !l.trim().is_empty())
                .map(|s| format!("{name}: {s}"))
                .collect()
        }
        _ => Vec::new(),
    }
}

#[cfg(target_os = "macos")]
fn launch_agents_dir() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Library")
        .join("LaunchAgents")
}

#[cfg(target_os = "macos")]
fn plist_label(kind: &str) -> String {
    format!("app.pa.core.{kind}")
}

#[cfg(target_os = "macos")]
fn plist_path(kind: &str) -> PathBuf {
    launch_agents_dir().join(format!("{}.plist", plist_label(kind)))
}

pub fn status(public_url: String) -> ServiceStatus {
    let health_ok = curl_health();
    let mut units = Vec::new();
    let mut errors = Vec::new();

    #[cfg(target_os = "linux")]
    {
        for u in LINUX_UNITS {
            let active = unit_active(u);
            if active != "active" {
                errors.extend(unit_journal_errors(u));
            }
            units.push(UnitStatus {
                name: u.to_string(),
                active,
            });
        }
        // Also pull failed status text
        if !health_ok {
            if let Ok(o) = Command::new("systemctl")
                .args([
                    "--user",
                    "--no-pager",
                    "--full",
                    "status",
                    "pa-core-server.service",
                    "pa-core-agent-sidecar.service",
                ])
                .output()
            {
                let text = String::from_utf8_lossy(&o.stdout);
                for line in text.lines().take(40) {
                    if line.contains("Failed")
                        || line.contains("error")
                        || line.contains("Error")
                        || line.contains("inactive")
                        || line.contains("activating")
                    {
                        errors.push(line.trim().to_string());
                    }
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        for kind in ["server", "sidecar", "tsnet"] {
            let label = plist_label(kind);
            let output = Command::new("launchctl")
                .args(["print", &format!("gui/{}/{}", users_uid(), label)])
                .output();
            let active = match output {
                Ok(o) if o.status.success() => "active".to_string(),
                Ok(_) => "inactive".to_string(),
                Err(_) => "unknown".to_string(),
            };
            units.push(UnitStatus {
                name: label,
                active,
            });
        }
        if !health_ok {
            errors.push(
                "PA health check failed on http://127.0.0.1:8788/api/health".into(),
            );
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = &units;
        if !health_ok {
            errors.push("Unsupported platform for service status".into());
        }
    }

    let running = health_ok
        || units
            .iter()
            .any(|u| u.active == "active" || u.active == "running");

    ServiceStatus {
        running,
        health_ok,
        units,
        errors,
        public_url,
        local_url: local_url(),
    }
}

#[cfg(target_os = "macos")]
fn users_uid() -> u32 {
    Command::new("id")
        .arg("-u")
        .output()
        .ok()
        .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse().ok())
        .unwrap_or(501)
}

pub fn start_or_restart(install_dir: &Path, force_restart: bool) -> Result<String, String> {
    // Prefer the in-tree ensure script on Linux.
    #[cfg(target_os = "linux")]
    {
        let script = install_dir.join("scripts").join("ensure-pa-server.sh");
        if !script.exists() {
            return Err(format!("missing {}", script.display()));
        }
        // Build release binary if needed (ensure script also builds).
        let mut cmd = Command::new("bash");
        cmd.arg(&script);
        if force_restart {
            cmd.arg("--restart");
        }
        let output = cmd
            .current_dir(install_dir)
            .output()
            .map_err(|e| format!("run ensure-pa-server: {e}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        if !output.status.success() {
            return Err(format!(
                "ensure-pa-server failed:\n{stdout}\n{stderr}"
            ));
        }
        // Wait briefly for health.
        for _ in 0..25 {
            if curl_health() {
                break;
            }
            thread::sleep(Duration::from_millis(400));
        }
        let _ = crate::tailscale::ensure_installed();
        return Ok(format!("{stdout}\n{stderr}").trim().to_string());
    }

    #[cfg(target_os = "macos")]
    {
        install_macos_launch_agents(install_dir)?;
        // Build server
        let build = Command::new("cargo")
            .args(["build", "--release", "-p", "pa-server"])
            .current_dir(install_dir)
            .output()
            .map_err(|e| format!("cargo build: {e}"))?;
        if !build.status.success() {
            return Err(format!(
                "cargo build failed: {}",
                String::from_utf8_lossy(&build.stderr)
            ));
        }
        // Build pa-tsnet if needed (phone HTTPS); needs Go >= 1.27 (tsnet/go.mod).
        // A prebuilt binary from pack-core.sh is reused as-is.
        let tsnet_bin = install_dir.join("target/release/pa-tsnet");
        if !tsnet_bin.is_file() && which_bin("go").is_some() {
            let build = Command::new("go")
                .args(["build", "-o", &tsnet_bin.display().to_string(), "."])
                .current_dir(install_dir.join("tsnet"))
                .output();
            match build {
                Ok(b) if b.status.success() => {}
                Ok(b) => eprintln!("pa-tsnet build failed (Go >= 1.27 required): {}", String::from_utf8_lossy(&b.stderr)),
                Err(e) => eprintln!("pa-tsnet build failed: {e}"),
            }
        }
        // npm install sidecar once
        let sidecar = install_dir.join("agent-sidecar");
        if sidecar.join("package.json").exists() {
            let _ = Command::new("npm")
                .args(["install", "--omit=dev"])
                .current_dir(&sidecar)
                .output();
        }
        for kind in ["sidecar", "server", "tsnet"] {
            // tsnet plist is only written when a pa-tsnet binary exists.
            if !plist_path(kind).is_file() {
                continue;
            }
            let label = plist_label(kind);
            let _ = Command::new("launchctl")
                .args(["bootout", &format!("gui/{}", users_uid()), &label])
                .output();
            let plist = plist_path(kind);
            let load = Command::new("launchctl")
                .args([
                    "bootstrap",
                    &format!("gui/{}", users_uid()),
                    &plist.display().to_string(),
                ])
                .output()
                .map_err(|e| format!("launchctl bootstrap: {e}"))?;
            if !load.status.success() && force_restart {
                // try kickstart
                let _ = Command::new("launchctl")
                    .args([
                        "kickstart",
                        "-k",
                        &format!("gui/{}/{}", users_uid(), label),
                    ])
                    .output();
            }
            let _ = load;
        }
        for _ in 0..25 {
            if curl_health() {
                break;
            }
            thread::sleep(Duration::from_millis(400));
        }
        let _ = crate::tailscale::ensure_installed();
        return Ok("macOS launch agents started".into());
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (install_dir, force_restart);
        Err("unsupported platform".into())
    }
}

#[cfg(target_os = "macos")]
fn install_macos_launch_agents(install_dir: &Path) -> Result<(), String> {
    let dir = launch_agents_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let state = state::pa_state_root();
    fs::create_dir_all(&state).map_err(|e| e.to_string())?;

    let server_bin = install_dir.join("target/release/pa-server");
    let sidecar_js = install_dir.join("agent-sidecar/src/server.mjs");
    let node = which_bin("node").unwrap_or_else(|| PathBuf::from("/usr/local/bin/node"));

    let server_plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>{label}</string>
  <key>ProgramArguments</key><array>
    <string>{bin}</string>
  </array>
  <key>WorkingDirectory</key><string>{cwd}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key><dict>
    <key>PA_REPO_ROOT</key><string>{cwd}</string>
    <key>PA_WEB_DIR</key><string>{cwd}/web</string>
    <key>PA_HOST</key><string>127.0.0.1</string>
    <key>PA_PORT</key><string>8788</string>
    <key>PA_SIDECAR_URL</key><string>http://127.0.0.1:8791</string>
  </dict>
  <key>StandardOutPath</key><string>{log}/pa-server.out.log</string>
  <key>StandardErrorPath</key><string>{log}/pa-server.err.log</string>
</dict></plist>
"#,
        label = plist_label("server"),
        bin = server_bin.display(),
        cwd = install_dir.display(),
        log = state.display(),
    );

    let sidecar_plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>{label}</string>
  <key>ProgramArguments</key><array>
    <string>{node}</string>
    <string>{js}</string>
  </array>
  <key>WorkingDirectory</key><string>{cwd}/agent-sidecar</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key><dict>
    <key>PA_AGENT_HOST</key><string>127.0.0.1</string>
    <key>PA_AGENT_PORT</key><string>8791</string>
  </dict>
  <key>StandardOutPath</key><string>{log}/pa-sidecar.out.log</string>
  <key>StandardErrorPath</key><string>{log}/pa-sidecar.err.log</string>
</dict></plist>
"#,
        label = plist_label("sidecar"),
        node = node.display(),
        js = sidecar_js.display(),
        cwd = install_dir.display(),
        log = state.display(),
    );

    fs::write(plist_path("server"), server_plist).map_err(|e| e.to_string())?;
    fs::write(plist_path("sidecar"), sidecar_plist).map_err(|e| e.to_string())?;
    // pa-tsnet: phone HTTPS over the tailnet. Only when a binary is available
    // (prebuilt from pack-core.sh, or built in start_or_restart).
    if install_dir.join("target/release/pa-tsnet").is_file() {
        let tsnet_plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>{label}</string>
  <key>ProgramArguments</key><array>
    <string>{bin}</string>
  </array>
  <key>WorkingDirectory</key><string>{cwd}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key><dict>
    <key>PA_TSNET_TARGET</key><string>http://127.0.0.1:8788</string>
    <key>PA_TSNET_CONTROL</key><string>127.0.0.1:8793</string>
    <key>PA_TSNET_STATE_DIR</key><string>{log}/tsnet</string>
  </dict>
  <key>StandardOutPath</key><string>{log}/pa-tsnet.out.log</string>
  <key>StandardErrorPath</key><string>{log}/pa-tsnet.err.log</string>
</dict></plist>
"#,
            label = plist_label("tsnet"),
            bin = install_dir.join("target/release/pa-tsnet").display(),
            cwd = install_dir.display(),
            log = state.display(),
        );
        fs::write(plist_path("tsnet"), tsnet_plist).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn which_bin(bin: &str) -> Option<PathBuf> {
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

/// Full uninstall: stop units/timers, remove state DB + host config markers.
/// Keeps the install directory on disk and records `last_install_dir`.
pub fn uninstall(cfg: &HostConfig) -> Result<HostConfig, String> {
    #[cfg(target_os = "linux")]
    {
        for u in LINUX_UNITS.iter() {
            let _ = Command::new("systemctl")
                .args(["--user", "stop", u])
                .output();
            let _ = Command::new("systemctl")
                .args(["--user", "disable", u])
                .output();
        }
        // Remove unit files we installed
        if let Some(home) = dirs::home_dir() {
            let unit_dir = home.join(".config/systemd/user");
            for name in [
                "pa-core-server.service",
                "pa-core-agent-sidecar.service",
                "pa-plugin-api.service",
            ] {
                let p = unit_dir.join(name);
                let _ = fs::remove_file(p);
            }
            let _ = Command::new("systemctl")
                .args(["--user", "daemon-reload"])
                .output();
        }
        crate::tailscale::serve_reset();
    }

    #[cfg(target_os = "macos")]
    {
        for kind in ["server", "sidecar", "tsnet"] {
            let label = plist_label(kind);
            let _ = Command::new("launchctl")
                .args(["bootout", &format!("gui/{}", users_uid()), &label])
                .output();
            let _ = fs::remove_file(plist_path(kind));
        }
        crate::tailscale::serve_reset();
    }

    // Remove PA runtime state (database, logs) and config.
    let pa_state = state::pa_state_root();
    if pa_state.exists() {
        fs::remove_dir_all(&pa_state)
            .map_err(|e| format!("remove {}: {e}", pa_state.display()))?;
    }
    let pa_cfg = state::pa_config_dir();
    if pa_cfg.exists() {
        fs::remove_dir_all(&pa_cfg).map_err(|e| format!("remove {}: {e}", pa_cfg.display()))?;
    }

    let mut next = cfg.clone();
    next.uninstalled = true;
    next.onboarding_complete = false;
    next.last_install_dir = Some(cfg.install_dir.clone());
    state::save_config(&next)?;
    Ok(next)
}

pub fn prepare_sidecar(install_dir: &Path) -> Result<(), String> {
    let sidecar = install_dir.join("agent-sidecar");
    if !sidecar.join("package.json").exists() {
        return Ok(());
    }
    let output = Command::new("npm")
        .args(["install", "--omit=dev"])
        .current_dir(&sidecar)
        .output()
        .map_err(|e| format!("npm install: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "npm install failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}
