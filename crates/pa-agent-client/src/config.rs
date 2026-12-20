use crate::error::AgentClientError;
use std::env;
use std::path::{Path, PathBuf};

/// Common PA paths resolved from env with the same defaults as pa-server / plugin-api.
#[derive(Debug, Clone)]
pub struct PaPaths {
    pub state_dir: PathBuf,
    pub config_path: PathBuf,
    pub sidecar_url: String,
    pub sidecar_token_path: PathBuf,
    pub default_cwd: PathBuf,
}

impl PaPaths {
    pub fn from_env() -> Self {
        Self {
            state_dir: state_dir(),
            config_path: config_path(),
            sidecar_url: sidecar_base(),
            sidecar_token_path: sidecar_token_path(),
            default_cwd: default_cwd(),
        }
    }
}

pub fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME").map(PathBuf::from)
}

pub fn state_dir() -> PathBuf {
    if let Ok(p) = env::var("PA_STATE_DIR") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".local/state/pa")
}

pub fn config_path() -> PathBuf {
    if let Ok(p) = env::var("PA_CONFIG") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".config/pa/config.toml")
}

pub fn default_cwd() -> PathBuf {
    if let Ok(p) = env::var("PA_CORE_ROOT") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("repos/pa-core")
}

pub fn sidecar_base() -> String {
    env::var("PA_SIDECAR_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            env::var("PA_AGENT_SIDECAR_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or_else(|| "http://127.0.0.1:8791".to_string())
        .trim_end_matches('/')
        .to_string()
}

pub fn sidecar_token_path() -> PathBuf {
    env::var("PA_SIDECAR_TOKEN_PATH")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state_dir().join("sidecar.token"))
}

pub fn sidecar_token() -> Result<String, AgentClientError> {
    if let Ok(env_tok) = env::var("PA_SIDECAR_TOKEN") {
        let t = env_tok.trim();
        if !t.is_empty() {
            return Ok(t.to_string());
        }
    }
    let path = sidecar_token_path();
    std::fs::read_to_string(&path)
        .map(|s| s.trim().to_string())
        .map_err(|exc| {
            AgentClientError::msg(format!(
                "sidecar token missing ({}): {exc}",
                path.display()
            ))
        })
}

pub fn read_toml_default_agent(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    if let Ok(data) = text.parse::<toml::Value>() {
        if let Some(agent) = data.get("default_agent").and_then(|v| v.as_str()) {
            let t = agent.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    let re = regex::Regex::new(r#"(?m)^\s*default_agent\s*=\s*"([^"]+)"\s*$"#).ok()?;
    re.captures(&text)
        .and_then(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
        .filter(|s| !s.is_empty())
}
