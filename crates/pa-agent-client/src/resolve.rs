use crate::config::{config_path, read_toml_default_agent};
use serde_json::{json, Value};
use std::path::Path;

/// Resolved provider/model for a plugin or core one-shot ask.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentSpec {
    pub id: String,
    pub provider: String,
    pub model: String,
}

fn load_models(path: Option<&Path>) -> Value {
    let Some(models_path) = path else {
        return json!({});
    };
    let raw = match std::fs::read_to_string(models_path) {
        Ok(s) => s,
        Err(_) => return json!({}),
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(v) if v.is_object() => v,
        _ => json!({}),
    }
}

/// Resolve provider/model: PA `default_agent` → optional plugin `models.json`.
pub fn resolve_default_agent(models_path: Option<&Path>) -> AgentSpec {
    let config = load_models(models_path);
    let agents = config
        .get("agents")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    let chosen = read_toml_default_agent(&config_path())
        .or_else(|| {
            config
                .get("defaultAgent")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "pi".to_string());
    let key = chosen.to_lowercase();

    let mut spec = Value::Object(serde_json::Map::new());
    if let Some(entry) = agents.get(&key) {
        if entry.is_object() {
            spec = entry.clone();
        }
    } else {
        for entry in agents.values() {
            if !entry.is_object() {
                continue;
            }
            let aliases = entry.get("aliases").and_then(|v| v.as_array());
            let hit = aliases
                .map(|arr| {
                    arr.iter().any(|a| {
                        a.as_str()
                            .map(|s| s.trim().eq_ignore_ascii_case(&key))
                            .unwrap_or(false)
                    })
                })
                .unwrap_or(false);
            if hit {
                spec = entry.clone();
                break;
            }
        }
    }

    let mut provider = spec
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or(&key)
        .trim()
        .to_string();
    if provider.is_empty() {
        provider = "pi".to_string();
    }
    let mut model = spec
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("auto")
        .trim()
        .to_string();
    if model.is_empty() {
        model = "auto".to_string();
    }
    // Legacy local-vllm labels in models.json must not override the PA default.
    if matches!(provider.as_str(), "vllm" | "openai" | "xai")
        && matches!(key.as_str(), "cursor" | "auto" | "cursor-agent")
    {
        provider = "cursor".to_string();
        model = "auto".to_string();
    }

    AgentSpec {
        id: key,
        provider,
        model,
    }
}
