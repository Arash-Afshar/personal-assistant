//! Persistent Host install state under `~/.local/state/pa-host/`.
//!
//! Always resolve under `$HOME` (or XDG_*). Never use a CWD-relative fallback —
//! macOS `.app` launches often have cwd `/`, and `dirs::state_dir()` is `None`
//! on Darwin, which previously tried to create `/.local/state` (EROFS).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostConfig {
    pub onboarding_complete: bool,
    pub install_dir: String,
    pub agent_id: String,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    pub last_install_dir: Option<String>,
    #[serde(default)]
    pub uninstalled: bool,
    /// When false, PA voice/mic transcription is disabled in the shell.
    #[serde(default)]
    pub voice_enabled: bool,
}

impl HostConfig {
    pub fn new(install_dir: impl Into<String>, agent_id: impl Into<String>) -> Self {
        Self {
            onboarding_complete: false,
            install_dir: install_dir.into(),
            agent_id: agent_id.into(),
            created_at: Utc::now(),
            last_install_dir: None,
            uninstalled: false,
            voice_enabled: false,
        }
    }
}

fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp"))
}

/// Prefer XDG_STATE_HOME / dirs::state_dir; else `~/.local/state` (incl. macOS).
fn state_home() -> PathBuf {
    if let Ok(v) = std::env::var("XDG_STATE_HOME") {
        let p = PathBuf::from(v.trim());
        if !p.as_os_str().is_empty() {
            return p;
        }
    }
    if let Some(p) = dirs::state_dir() {
        return p;
    }
    home_dir().join(".local").join("state")
}

/// Prefer XDG_CONFIG_HOME; else `~/.config` so we match pa-server defaults on
/// every OS (do not use macOS Application Support here).
fn config_home() -> PathBuf {
    if let Ok(v) = std::env::var("XDG_CONFIG_HOME") {
        let p = PathBuf::from(v.trim());
        if !p.as_os_str().is_empty() {
            return p;
        }
    }
    home_dir().join(".config")
}

pub fn host_state_root() -> PathBuf {
    state_home().join("pa-host")
}

pub fn config_path() -> PathBuf {
    host_state_root().join("config.json")
}

pub fn pa_state_root() -> PathBuf {
    state_home().join("pa")
}

pub fn pa_config_dir() -> PathBuf {
    config_home().join("pa")
}

pub fn load_config() -> Option<HostConfig> {
    let path = config_path();
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn save_config(cfg: &HostConfig) -> Result<(), String> {
    let root = host_state_root();
    fs::create_dir_all(&root).map_err(|e| format!("create state dir: {e}"))?;
    let path = config_path();
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    fs::write(&tmp, json).map_err(|e| format!("write config: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("rename config: {e}"))?;
    Ok(())
}

pub fn default_install_dir_suggestion() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("pa")
}

pub fn write_pa_config(
    install_dir: &Path,
    agent_id: &str,
    voice_enabled: bool,
) -> Result<(), String> {
    let cfg_dir = pa_config_dir();
    fs::create_dir_all(&cfg_dir).map_err(|e| format!("create pa config: {e}"))?;
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let plugins_private = home.join("repos").join("pa-plugins-private");
    let plugins_public = home.join("repos").join("pa-plugins-public");
    let state = pa_state_root();
    let web = install_dir.join("web");
    let body = format!(
        r#"host = "127.0.0.1"
port = 8788
state_dir = "{state}"
web_dir = "{web}"
sidecar_url = "http://127.0.0.1:8791"
plugin_api_url = "http://127.0.0.1:8792"
localhost_open = false
default_agent = "{agent}"
voice_enabled = {voice}
plugins_dirs = [
  "{private}",
  "{public}",
]
"#,
        state = state.display(),
        web = web.display(),
        agent = agent_id,
        voice = if voice_enabled { "true" } else { "false" },
        private = plugins_private.display(),
        public = plugins_public.display(),
    );
    fs::write(cfg_dir.join("config.toml"), body).map_err(|e| format!("write config.toml: {e}"))?;
    Ok(())
}
