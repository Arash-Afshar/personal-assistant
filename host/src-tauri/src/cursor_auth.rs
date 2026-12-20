//! Cursor subscription sign-in for Host onboarding (via agent-sidecar script).

use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn path_with_node() -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        parts.push(home.join(".local/node/bin").display().to_string());
        parts.push(home.join(".local/bin").display().to_string());
    }
    parts.push("/usr/local/bin".into());
    parts.push("/opt/homebrew/bin".into());
    if let Ok(existing) = std::env::var("PATH") {
        parts.push(existing);
    }
    Some(parts.join(":"))
}

fn node_bin() -> PathBuf {
    if let Some(path) = path_with_node() {
        if let Ok(output) = Command::new("which")
            .env("PATH", &path)
            .arg("node")
            .output()
        {
            if output.status.success() {
                let s = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !s.is_empty() {
                    return PathBuf::from(s);
                }
            }
        }
    }
    if let Some(home) = dirs::home_dir() {
        let local = home.join(".local/node/bin/node");
        if local.is_file() {
            return local;
        }
    }
    PathBuf::from("node")
}

fn npm_bin() -> PathBuf {
    if let Some(path) = path_with_node() {
        if let Ok(output) = Command::new("which")
            .env("PATH", &path)
            .arg("npm")
            .output()
        {
            if output.status.success() {
                let s = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !s.is_empty() {
                    return PathBuf::from(s);
                }
            }
        }
    }
    if let Some(home) = dirs::home_dir() {
        let local = home.join(".local/node/bin/npm");
        if local.is_file() {
            return local;
        }
    }
    PathBuf::from("npm")
}

/// Prefer the extracted install; fall back to the Host checkout's sibling tree.
pub fn resolve_sidecar_dir(install_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = install_dir {
        let candidate = dir.join("agent-sidecar");
        if candidate.join("scripts/host-cursor-auth.mjs").is_file()
            || candidate.join("src/auth.mjs").is_file()
        {
            return Some(candidate);
        }
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let sibling = manifest.join("../../agent-sidecar");
    if sibling.join("src/auth.mjs").is_file() {
        return Some(sibling);
    }
    None
}

fn ensure_deps(sidecar: &Path) -> Result<(), String> {
    let marker = sidecar.join("node_modules/@cursor/sdk");
    if marker.exists() {
        return Ok(());
    }
    let mut cmd = Command::new(npm_bin());
    cmd.args(["install", "--omit=dev"]).current_dir(sidecar);
    if let Some(path) = path_with_node() {
        cmd.env("PATH", path);
    }
    let status = cmd
        .status()
        .map_err(|e| format!("npm install (agent-sidecar): {e}"))?;
    if !status.success() {
        return Err("npm install failed in agent-sidecar — need Node.js on PATH".into());
    }
    Ok(())
}

fn run_json_cmd(sidecar: &Path, cmd: &str) -> Result<Value, String> {
    ensure_deps(sidecar)?;
    let script = sidecar.join("scripts/host-cursor-auth.mjs");
    if !script.is_file() {
        return Err(format!("missing {}", script.display()));
    }
    let mut c = Command::new(node_bin());
    c.arg(&script).arg(cmd).current_dir(sidecar);
    if let Some(path) = path_with_node() {
        c.env("PATH", path);
    }
    let output = c.output().map_err(|e| format!("cursor auth: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let value: Value = serde_json::from_str(&stdout).unwrap_or_else(|_| {
        serde_json::json!({
            "ok": false,
            "error": if stdout.is_empty() { stderr } else { stdout },
        })
    });
    if !output.status.success() || value.get("ok") == Some(&Value::Bool(false)) {
        let err = value
            .get("error")
            .and_then(|e| e.as_str())
            .unwrap_or("cursor auth failed");
        return Err(err.to_string());
    }
    Ok(value)
}

pub fn status(install_dir: Option<&Path>) -> Result<Value, String> {
    let sidecar = resolve_sidecar_dir(install_dir).ok_or_else(|| {
        "agent-sidecar not found — finish the install folder step first".to_string()
    })?;
    let mut value = run_json_cmd(&sidecar, "status")?;
    let signed_in = is_signed_in(&value);
    if let Some(map) = value.as_object_mut() {
        map.insert("signedIn".into(), Value::Bool(signed_in));
    }
    Ok(value)
}

pub fn login_cancel(install_dir: Option<&Path>) -> Result<Value, String> {
    let sidecar = resolve_sidecar_dir(install_dir).ok_or_else(|| {
        "agent-sidecar not found — finish the install folder step first".to_string()
    })?;
    run_json_cmd(&sidecar, "cancel")
}

/// Full browser sign-in in one Node process (URL → open browser → wait).
/// `on_url` is called as soon as Cursor returns the login URL.
pub fn login_flow<F>(install_dir: Option<&Path>, mut on_url: F) -> Result<Value, String>
where
    F: FnMut(&str),
{
    let sidecar = resolve_sidecar_dir(install_dir).ok_or_else(|| {
        "agent-sidecar not found — finish the install folder step first".to_string()
    })?;
    ensure_deps(&sidecar)?;
    let script = sidecar.join("scripts/host-cursor-auth.mjs");
    if !script.is_file() {
        return Err(format!("missing {}", script.display()));
    }

    let mut cmd = Command::new(node_bin());
    cmd.arg(&script)
        .arg("login-flow")
        .current_dir(&sidecar)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(path) = path_with_node() {
        cmd.env("PATH", path);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("spawn cursor login-flow: {e}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "missing stdout from cursor login-flow".to_string())?;
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    let mut saw_url = false;
    let mut done: Option<Value> = None;
    let deadline = Instant::now() + Duration::from_secs(600);

    while Instant::now() < deadline {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break, // EOF
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let value: Value = match serde_json::from_str(trimmed) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let phase = value.get("phase").and_then(|p| p.as_str()).unwrap_or("");
                if phase == "url" {
                    if let Some(url) = value.get("loginUrl").and_then(|u| u.as_str()) {
                        if !url.is_empty() {
                            on_url(url);
                            saw_url = true;
                        }
                    }
                    if !saw_url {
                        let _ = child.kill();
                        return Err(
                            "Grok Build did not return a login URL — check network and try again"
                                .into(),
                        );
                    }
                } else if phase == "done" {
                    done = Some(value);
                    break;
                }
            }
            Err(e) => {
                let _ = child.kill();
                return Err(format!("read cursor login-flow: {e}"));
            }
        }
    }

    let status = child
        .wait()
        .map_err(|e| format!("wait cursor login-flow: {e}"))?;
    let Some(value) = done else {
        if Instant::now() >= deadline {
            return Err("Grok Build sign-in timed out — complete the browser page and try again".into());
        }
        return Err("Grok Build sign-in ended without a result".into());
    };
    if !status.success() || value.get("ok") == Some(&Value::Bool(false)) {
        let err = value
            .get("error")
            .and_then(|e| e.as_str())
            .unwrap_or("cursor sign-in failed");
        return Err(err.to_string());
    }
    Ok(value)
}

fn is_signed_in(status: &Value) -> bool {
    match status.get("status").and_then(|s| s.as_str()) {
        Some(s)
            if s.eq_ignore_ascii_case("logged-in") || s.eq_ignore_ascii_case("authenticated") =>
        {
            true
        }
        _ => status
            .get("email")
            .and_then(|e| e.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false),
    }
}
