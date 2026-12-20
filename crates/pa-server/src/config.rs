use anyhow::{Context, Result};
use serde::Deserialize;
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub state_dir: PathBuf,
    pub web_dir: PathBuf,
    pub plugins_dirs: Vec<PathBuf>,
    pub sidecar_url: String,
    pub plugin_api_url: String,
    /// When true, loopback peers skip bearer auth. Keep false whenever the
    /// server is reached via Tailscale Serve / a reverse proxy (those peers
    /// often appear as 127.0.0.1). Opt in only for local-only development.
    pub localhost_open: bool,
    /// When false, mic / voice transcription is disabled (no local STT model).
    /// Missing key defaults to true so existing installs keep working.
    #[serde(default = "default_voice_enabled")]
    pub voice_enabled: bool,
}

fn default_voice_enabled() -> bool {
    true
}

impl Default for Config {
    fn default() -> Self {
        let home = pa_plugin_api::home_dir();
        let repo = discover_repo_root();
        Self {
            host: "127.0.0.1".into(),
            port: 8788,
            state_dir: home.join(".local/state/pa"),
            web_dir: repo.join("web"),
            plugins_dirs: vec![
                home.join("repos/pa-plugins-private"),
                home.join("repos/pa-plugins-public"),
            ],
            sidecar_url: "http://127.0.0.1:8791".into(),
            plugin_api_url: "http://127.0.0.1:8792".into(),
            localhost_open: false,
            voice_enabled: true,
        }
    }
}

impl Config {
    pub fn load() -> Result<Self> {
        let mut cfg = Config::default();
        if let Ok(path) = std::env::var("PA_CONFIG") {
            let text = fs::read_to_string(&path)
                .with_context(|| format!("read PA_CONFIG {path}"))?;
            let file: Config = toml::from_str(&text)?;
            cfg = file;
        } else {
            let default_path = pa_plugin_api::home_dir().join(".config/pa/config.toml");
            if default_path.is_file() {
                let text = fs::read_to_string(&default_path)?;
                cfg = toml::from_str(&text)?;
            }
        }
        if let Ok(v) = std::env::var("PA_HOST") {
            cfg.host = v;
        }
        reject_non_loopback_bind(&cfg.host)?;
        if let Ok(v) = std::env::var("PA_PORT") {
            cfg.port = v.parse().context("PA_PORT")?;
        }
        if let Ok(v) = std::env::var("PA_STATE_DIR") {
            cfg.state_dir = PathBuf::from(v);
        }
        if let Ok(v) = std::env::var("PA_WEB_DIR") {
            cfg.web_dir = PathBuf::from(v);
        }
        if let Ok(v) = std::env::var("PA_SIDECAR_URL") {
            cfg.sidecar_url = v;
        }
        if let Ok(v) = std::env::var("PA_PLUGIN_API_URL") {
            cfg.plugin_api_url = v;
        }
        if let Ok(v) = std::env::var("PA_PLUGINS_DIRS") {
            cfg.plugins_dirs = v
                .split(':')
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .collect();
        }
        fs::create_dir_all(&cfg.state_dir)?;
        fs::create_dir_all(cfg.state_dir.join("plugins"))?;
        Ok(cfg)
    }

    pub fn db_path(&self) -> PathBuf {
        self.state_dir.join("pa.sqlite")
    }

    pub fn token_path(&self) -> PathBuf {
        self.state_dir.join("device.token")
    }

    /// Shared secret between pa-server and the agent sidecar (not the device pair token).
    pub fn sidecar_token_path(&self) -> PathBuf {
        self.state_dir.join("sidecar.token")
    }
}

/// Refuse non-loopback binds unless `PA_ALLOW_REMOTE_BIND=1` (mirrors sidecar).
fn reject_non_loopback_bind(host: &str) -> Result<()> {
    let host = host.trim();
    if host.is_empty() {
        anyhow::bail!("host must not be empty");
    }
    if host.eq_ignore_ascii_case("localhost")
        || host == "127.0.0.1"
        || host == "::1"
        || host == "[::1]"
    {
        return Ok(());
    }
    if std::env::var_os("PA_ALLOW_REMOTE_BIND").is_some_and(|v| v == "1") {
        tracing::warn!(
            "PA_HOST={host} binds a non-loopback interface (PA_ALLOW_REMOTE_BIND=1)"
        );
        return Ok(());
    }
    anyhow::bail!(
        "refusing PA_HOST={host}: bind loopback (127.0.0.1) or set PA_ALLOW_REMOTE_BIND=1 \
         (Tailscale remotes should use pa-tsnet, not a public bind)"
    );
}

fn discover_repo_root() -> PathBuf {
    if let Ok(v) = std::env::var("PA_REPO_ROOT") {
        return PathBuf::from(v);
    }
    // crates/pa-server/src -> repo root
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
}
