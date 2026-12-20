//! Client for `pa-agent-sidecar` — the same agent path PA core chat uses.
//!
//! `pa-server` and plugins both use [`Sidecar`] (or [`ask`] for one-shot NL).
//! Do **not** shell out to `grok` / `agent` / `cursor-agent` for product NL;
//! that forks auth, models, and tool policy away from the sidecar.

mod config;
mod error;
mod resolve;
mod sidecar;

pub use config::{default_cwd, sidecar_base, sidecar_token, state_dir, PaPaths};
pub use error::AgentClientError;
pub use resolve::{resolve_default_agent, AgentSpec};
pub use sidecar::{AskOptions, BusyTurn, Sidecar, SidecarClient};

/// One-shot NL ask through the sidecar (create session → turn → delete).
///
/// Resolves provider/model from `~/.config/pa/config.toml` `default_agent` and
/// optional `models.json` unless `opts.provider` / `opts.model` override.
pub async fn ask(text: &str, opts: AskOptions<'_>) -> Result<String, AgentClientError> {
    let prompt = text.trim();
    if prompt.is_empty() {
        return Err(AgentClientError::msg("empty agent prompt"));
    }

    let spec = resolve_default_agent(opts.models_path);
    let provider = opts
        .provider
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(spec.provider.as_str());
    let model = opts
        .model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(spec.model.as_str());
    let cwd = opts
        .cwd
        .map(|p| p.display().to_string())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| default_cwd().display().to_string());

    let client = Sidecar::from_env()?;
    client
        .ask_once(prompt, &cwd, provider, model, opts.timeout_secs)
        .await
}
