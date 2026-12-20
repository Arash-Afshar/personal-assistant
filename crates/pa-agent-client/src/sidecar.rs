use crate::config::{sidecar_base, sidecar_token};
use crate::error::AgentClientError;
use futures::StreamExt;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION};
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;
use uuid::Uuid;

/// Options for [`crate::ask`] / [`Sidecar::ask_once`].
#[derive(Debug, Clone, Default)]
pub struct AskOptions<'a> {
    pub cwd: Option<&'a Path>,
    pub provider: Option<&'a str>,
    pub model: Option<&'a str>,
    pub models_path: Option<&'a Path>,
    pub timeout_secs: u64,
}

impl<'a> AskOptions<'a> {
    pub fn new(timeout_secs: u64) -> Self {
        Self {
            timeout_secs,
            ..Default::default()
        }
    }

    pub fn cwd(mut self, cwd: &'a Path) -> Self {
        self.cwd = Some(cwd);
        self
    }

    pub fn models_path(mut self, path: &'a Path) -> Self {
        self.models_path = Some(path);
        self
    }
}

/// Row from `GET /v1/turns/busy`.
#[derive(Clone, Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct BusyTurn {
    pub session_id: String,
    pub turn_id: Option<String>,
    pub agent_id: Option<String>,
    pub busy_since: Option<i64>,
}

/// HTTP client for `pa-agent-sidecar` (`:8791`).
///
/// Used by pa-server for long chat turns and by plugins for one-shot asks.
#[derive(Clone)]
pub struct Sidecar {
    base: String,
    /// Long timeout for NDJSON turn streams (tool loops).
    http: Client,
    /// Short timeout for health / cancel / meta / session create.
    control: Client,
}

/// Back-compat alias used by some call sites.
pub type SidecarClient = Sidecar;

impl Sidecar {
    pub fn new(base: impl Into<String>, token: impl Into<String>) -> Self {
        let token = token.into();
        let mut headers = HeaderMap::new();
        if !token.is_empty() {
            let value = format!("Bearer {token}");
            if let Ok(hv) = HeaderValue::from_str(&value) {
                headers.insert(AUTHORIZATION, hv);
            }
        }
        Self {
            base: base.into().trim_end_matches('/').to_string(),
            http: Client::builder()
                .timeout(Duration::from_secs(3600))
                .default_headers(headers.clone())
                .build()
                .expect("sidecar http client"),
            control: Client::builder()
                .timeout(Duration::from_secs(8))
                .default_headers(headers)
                .build()
                .expect("sidecar control client"),
        }
    }

    pub fn from_env() -> Result<Self, AgentClientError> {
        Ok(Self::new(sidecar_base(), sidecar_token()?))
    }

    pub fn base_url(&self) -> &str {
        &self.base
    }

    pub async fn health(&self) -> bool {
        self.control
            .get(format!("{}/health", self.base))
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false)
    }

    pub async fn busy_sessions(&self) -> Result<Vec<BusyTurn>, AgentClientError> {
        let res = self
            .control
            .get(format!("{}/v1/turns/busy", self.base))
            .send()
            .await
            .map_err(|exc| AgentClientError::msg(format!("sidecar busy: {exc}")))?;
        if !res.status().is_success() {
            return Err(AgentClientError::msg("sidecar busy list failed"));
        }
        let val: Value = res.json().await.unwrap_or(Value::Null);
        if let Some(arr) = val.get("turns").and_then(|t| t.as_array()) {
            let mut out = Vec::new();
            for item in arr {
                if let Ok(row) = serde_json::from_value::<BusyTurn>(item.clone()) {
                    if !row.session_id.is_empty() {
                        out.push(row);
                    }
                }
            }
            return Ok(out);
        }
        // Back-compat: `{ sessionIds: [...] }`
        let ids = val
            .get("sessionIds")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(ids
            .into_iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .filter(|s| !s.is_empty())
            .map(|session_id| BusyTurn {
                session_id,
                ..BusyTurn::default()
            })
            .collect())
    }

    pub async fn ensure_session(
        &self,
        session_id: &str,
        cwd: &str,
        provider: &str,
        model: &str,
        resume_id: Option<&str>,
    ) -> Result<Value, AgentClientError> {
        let body = json!({
            "sessionId": session_id,
            "cwd": cwd,
            "provider": provider,
            "model": model,
            "resumeId": resume_id,
        });
        let res = self
            .http
            .post(format!("{}/v1/sessions", self.base))
            .json(&body)
            .send()
            .await
            .map_err(|exc| AgentClientError::msg(format!("sidecar create session: {exc}")))?;
        let status = res.status();
        let val: Value = res.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            return Err(AgentClientError::msg(format!(
                "sidecar session create failed: {}",
                val.get("error")
                    .and_then(|e| e.as_str())
                    .unwrap_or("unknown")
            )));
        }
        Ok(val)
    }

    pub async fn agent_meta(&self, session_id: &str) -> Result<Value, AgentClientError> {
        let res = self
            .control
            .get(format!("{}/v1/sessions/{session_id}/agent", self.base))
            .send()
            .await
            .map_err(|exc| AgentClientError::msg(format!("sidecar agent meta: {exc}")))?;
        Ok(res.json().await.unwrap_or(Value::Null))
    }

    pub async fn delete_session(&self, session_id: &str) -> Result<(), AgentClientError> {
        let _ = self
            .control
            .delete(format!("{}/v1/sessions/{session_id}", self.base))
            .send()
            .await;
        Ok(())
    }

    pub async fn cancel(&self, session_id: &str) -> Result<(), AgentClientError> {
        let _ = self
            .control
            .post(format!("{}/v1/sessions/{session_id}/cancel", self.base))
            .send()
            .await?;
        Ok(())
    }

    /// Stream a turn; invoke `on_event` for each NDJSON object. Always ends with done/error.
    pub async fn run_turn<F, Fut>(
        &self,
        session_id: &str,
        turn_id: &str,
        text: &str,
        memory_pack: Option<&Value>,
        mut on_event: F,
    ) -> Result<(), AgentClientError>
    where
        F: FnMut(Value) -> Fut,
        Fut: std::future::Future<Output = Result<(), AgentClientError>>,
    {
        let body = json!({
            "text": text,
            "turnId": turn_id,
            "memoryPack": memory_pack,
        });
        let res = self
            .http
            .post(format!("{}/v1/sessions/{session_id}/turns", self.base))
            .json(&body)
            .send()
            .await
            .map_err(|exc| AgentClientError::msg(format!("sidecar turn: {exc}")))?;
        if !res.status().is_success() {
            let err: Value = res.json().await.unwrap_or(Value::Null);
            return Err(AgentClientError::msg(
                err.get("error")
                    .and_then(|e| e.as_str())
                    .unwrap_or("sidecar turn failed")
                    .to_string(),
            ));
        }
        let mut stream = res.bytes_stream();
        let mut buf = String::new();
        let mut saw_terminal = false;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|exc| {
                AgentClientError::msg(format!(
                    "sidecar stream failed (connection lost or HTTP client timeout): {exc}"
                ))
            })?;
            buf.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(pos) = buf.find('\n') {
                let line = buf[..pos].trim().to_string();
                buf = buf[pos + 1..].to_string();
                if line.is_empty() {
                    continue;
                }
                let event: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
                let ty = event.get("type").and_then(|t| t.as_str()).unwrap_or("");
                if ty == "done" || ty == "error" {
                    saw_terminal = true;
                }
                on_event(event).await?;
            }
        }
        if !saw_terminal {
            on_event(json!({
                "type": "error",
                "turnId": turn_id,
                "error": "sidecar stream ended without terminal event",
            }))
            .await?;
        }
        Ok(())
    }

    /// Stream one turn; collect assistant `message` text deltas until done/error.
    pub async fn run_turn_collect_text(
        &self,
        session_id: &str,
        turn_id: &str,
        text: &str,
    ) -> Result<String, AgentClientError> {
        let mut parts: Vec<String> = Vec::new();
        let mut error: Option<String> = None;
        self.run_turn(session_id, turn_id, text, None, |event| {
            let typ = event.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match typ {
                "message" => {
                    if let Some(chunk_text) = event.get("text").and_then(|v| v.as_str()) {
                        if !chunk_text.is_empty() {
                            parts.push(chunk_text.to_string());
                        }
                    }
                }
                "error" => {
                    error = Some(
                        event
                            .get("error")
                            .and_then(|v| v.as_str())
                            .unwrap_or("sidecar turn error")
                            .to_string(),
                    );
                }
                _ => {}
            }
            async { Ok(()) }
        })
        .await?;
        if let Some(err) = error {
            return Err(AgentClientError::msg(err));
        }
        let out = parts.join("").trim().to_string();
        if out.is_empty() {
            return Err(AgentClientError::msg("empty sidecar agent reply"));
        }
        Ok(out)
    }

    /// Ephemeral session: create → one turn → delete.
    pub async fn ask_once(
        &self,
        text: &str,
        cwd: &str,
        provider: &str,
        model: &str,
        timeout_secs: u64,
    ) -> Result<String, AgentClientError> {
        let session_id = format!("plugin-{}", Uuid::new_v4().simple());
        let turn_full = Uuid::new_v4().simple().to_string();
        let turn_id = format!("turn-{}", &turn_full[..12]);
        let timeout = Duration::from_secs(timeout_secs.max(1));

        let result = tokio::time::timeout(timeout, async {
            self.ensure_session(&session_id, cwd, provider, model, None)
                .await?;
            self.run_turn_collect_text(&session_id, &turn_id, text).await
        })
        .await
        .map_err(|_| AgentClientError::msg("sidecar ask timed out"))?;

        let _ = self.delete_session(&session_id).await;
        let _ = self.cancel(&session_id).await;
        result
    }
}
