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
    /// Provider new sessions start with when the client does not specify one
    /// ("pi" | "claude" | "codex" | "cursor"). Missing key defaults to "pi".
    /// The sidecar may still fall back to another provider if this one is
    /// unavailable, but the chat is created (and labelled) with the user's
    /// configured choice instead of a hard-coded "pi".
    #[serde(default = "default_agent")]
    pub default_agent: String,
}

fn default_agent() -> String {
    "pi".to_string()
}

fn default_voice_enabled() -> bool {
    // Opt-in: voice needs the model + voice-stt deps installed, so a
    // config file that omits the flag (or no config at all) leaves the
    // mic off until the user explicitly enables it.
    false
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
            voice_enabled: false,
            default_agent: "pi".to_string(),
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
            cfg.state_dir = expand_tilde(&v);
        }
        if let Ok(v) = std::env::var("PA_WEB_DIR") {
            cfg.web_dir = expand_tilde(&v);
        }
        if let Ok(v) = std::env::var("PA_DEFAULT_AGENT") {
            cfg.default_agent = v;
        }
        // Expand `~` (and `~/`) in every path from the config file — the
        // install prompt uses `~` for state_dir/web_dir/plugins_dirs.
        cfg.state_dir = expand_tilde_path(&cfg.state_dir);
        cfg.web_dir = expand_tilde_path(&cfg.web_dir);
        cfg.plugins_dirs = cfg
            .plugins_dirs
            .into_iter()
            .map(|p| expand_tilde_path(&p))
            .collect();
        cfg.default_agent = normalize_default_agent(&cfg.default_agent);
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

/// Expand a leading `~` / `~/` against $HOME. Other paths are untouched.
fn expand_tilde(value: &str) -> PathBuf {
    let trimmed = value.trim();
    if trimmed == "~" || trimmed.starts_with("~/") {
        let rest = trimmed.strip_prefix('~').unwrap_or("");
        pa_plugin_api::home_dir().join(rest.trim_start_matches('/'))
    } else {
        PathBuf::from(trimmed)
    }
}

fn expand_tilde_path(path: &std::path::Path) -> PathBuf {
    expand_tilde(&path.to_string_lossy())
}

/// Keep only known providers; anything else falls back to "pi" so a typo in
/// config.toml cannot create sessions the sidecar cannot route.
fn normalize_default_agent(agent: &str) -> String {
    match agent.trim().to_lowercase().as_str() {
        "pi" | "claude" | "codex" | "cursor" => agent.trim().to_lowercase(),
        _ => "pi".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::{expand_tilde, normalize_default_agent};
    use std::path::PathBuf;

    #[test]
    fn tilde_expands_against_home() {
        let home = pa_plugin_api::home_dir();
        assert_eq!(expand_tilde("~"), home);
        assert_eq!(expand_tilde("~/.local/state/pa"), home.join(".local/state/pa"));
        assert_eq!(expand_tilde("/abs/path"), PathBuf::from("/abs/path"));
        assert_eq!(expand_tilde("relative/path"), PathBuf::from("relative/path"));
        // `~user` is not expanded (no user lookup) — stays literal.
        assert_eq!(expand_tilde("~other/x"), PathBuf::from("~other/x"));
    }

    #[test]
    fn default_agent_normalizes() {
        assert_eq!(normalize_default_agent("Cursor"), "cursor");
        assert_eq!(normalize_default_agent(" bogus "), "pi");
        assert_eq!(normalize_default_agent(""), "pi");
    }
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
