use crate::deliverables::{self, harvest_pa_out, resolve_download};
use crate::error::ApiError;
use crate::pending_resume::{self, ResumeSpec};
use crate::routes::proxy::plugin_api_proxy;
use crate::routes::auth::{
    auth_middleware, clear_device_cookie, health, is_trusted_local_open, issue_device_cookie,
    pair_json, pair_page,
};
use crate::routes::memory::{get_memory, put_profile};
use crate::routes::plugins::{list_plugins, plugin_asset, plugin_index};
use crate::state::{AppState, SequencedEvent};
use crate::store::{title_from_message, Digest, Message, Store};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::Response;
use axum::routing::{any, get, post, put};
use axum::{Json, Router};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::SystemTime;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use uuid::Uuid;

/// Max raw voice / media body (matches plugin-api MEDIA_BODY_LIMIT ≈ 110 MB).
pub const VOICE_BODY_LIMIT: usize = 110 * 1024 * 1024;

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/plugins", get(list_plugins))
        .route("/api/projects", get(list_projects).post(create_project))
        .route(
            "/api/projects/{id}/sessions",
            get(list_sessions).post(create_session),
        )
        .route("/api/sessions", post(create_unfiled_session))
        .route("/api/sessions/{id}", get(session_snapshot))
        .route("/api/sessions/{id}/messages", get(list_messages))
        .route("/api/sessions/{id}/send", post(send_message))
        .route("/api/sessions/{id}/voice", post(session_voice))
        .route("/api/sessions/{id}/attachments", post(session_attachment))
        .route("/api/sessions/{id}/files/{file_id}", get(session_file_download))
        .route("/api/sessions/{id}/events", get(session_events))
        .route("/api/sessions/{id}/agent", get(session_agent))
        .route("/api/sessions/{id}/cancel", post(cancel_session))
        .route("/api/transcribe", any(plugin_api_proxy))
        .route("/api/memory", get(get_memory))
        .route("/api/memory/profile", put(put_profile))
        .route("/api/audit/stats", get(audit_stats))
        .route("/api/turns/{id}/audit", get(turn_audit))
        .route("/api/audit/export", get(audit_export))
        // Plugin backends declare `backend.api_prefixes` in plugin.toml; unmatched
        // /api/<prefix> paths are proxied to plugin-api when the prefix is known.
        .route("/api/{prefix}", any(plugin_api_prefix_proxy))
        .route("/api/{prefix}/{*rest}", any(plugin_api_prefix_proxy))
        .route("/pair", get(pair_page))
        .route("/api/pair", get(pair_json))
        .route("/api/auth/cookie", post(issue_device_cookie).delete(clear_device_cookie))
        .route("/plugin/{id}/{*path}", get(plugin_asset))
        .route("/plugin/{id}/", get(plugin_index))
        .route("/plugin/{id}", get(plugin_index))
        .layer(DefaultBodyLimit::max(VOICE_BODY_LIMIT))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth_middleware,
        ))
        .with_state(state)
}

/// Core `/api/*` first path segments that must never be treated as plugin-api prefixes.
fn is_reserved_api_prefix(prefix: &str) -> bool {
    matches!(
        prefix,
        "health"
            | "plugins"
            | "projects"
            | "sessions"
            | "memory"
            | "pair"
            | "auth"
            | "transcribe"
    )
}

fn valid_plugin_api_prefix(prefix: &str) -> bool {
    !prefix.is_empty()
        && prefix
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Proxy `/api/<prefix>` to plugin-api only when a discovered plugin declares that
/// prefix in `backend.api_prefixes`.
async fn plugin_api_prefix_proxy(
    State(state): State<AppState>,
    req: Request,
) -> Result<Response, StatusCode> {
    let path = req.uri().path();
    let prefix = path
        .strip_prefix("/api/")
        .unwrap_or("")
        .split('/')
        .next()
        .unwrap_or("");
    if is_reserved_api_prefix(prefix) || !valid_plugin_api_prefix(prefix) {
        return Err(StatusCode::NOT_FOUND);
    }
    let allowed = {
        let plugins = state.plugins.read().await;
        let ok = plugins
            .iter()
            .any(|p| p.api_prefixes().any(|p| p == prefix));
        ok
    };
    if !allowed {
        return Err(StatusCode::NOT_FOUND);
    }
    plugin_api_proxy(State(state), req).await
}

async fn list_projects(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    let projects = state.store.list_projects()?;
    Ok(Json(json!({ "projects": projects })))
}

#[derive(Deserialize)]
pub struct CreateProject {
    name: String,
    cwd: Option<String>,
    area: Option<String>,
}

async fn create_project(
    State(state): State<AppState>,
    Json(body): Json<CreateProject>,
) -> Result<Json<Value>, ApiError> {
    let raw = body
        .cwd
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| state.config.web_dir.parent().unwrap().display().to_string());
    let cwd = validate_project_cwd(&raw)?;
    let project = state
        .store
        .create_project(&body.name, &cwd, body.area.as_deref())?;
    // Seed empty project card
    let _ = state
        .store
        .upsert_project_card(&project.id, &project.name, "");
    Ok(Json(json!({ "project": project })))
}

async fn list_sessions(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let sessions = state.store.list_sessions(&id)?;
    Ok(Json(json!({ "sessions": sessions })))
}

#[derive(Deserialize)]
pub struct CreateSession {
    title: Option<String>,
    provider: Option<String>,
    model: Option<String>,
}

/// Provider for a new session: explicit client choice wins, otherwise the
/// configured `default_agent` (never a hard-coded "pi" when the user
/// picked e.g. Cursor at install time).
fn new_session_provider(state: &AppState, explicit: Option<&str>) -> String {
    explicit
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.config.default_agent.clone())
}

async fn create_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<CreateSession>,
) -> Result<Json<Value>, ApiError> {
    let session = state.store.create_session(
        &id,
        body.title.as_deref().unwrap_or("New chat"),
        &new_session_provider(&state, body.provider.as_deref()),
        body.model.as_deref().unwrap_or("auto"),
    )?;
    Ok(Json(json!({ "session": session })))
}

/// Chat-first: open under the visible PA project immediately; first message may refile.
async fn create_unfiled_session(
    State(state): State<AppState>,
    Json(body): Json<CreateSession>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    // Default cwd is pa-core so agents never land on a generic ~/repos or legacy tree.
    let cwd = pa_plugin_api::home_dir()
        .join("repos")
        .join("pa-core")
        .display()
        .to_string();
    let project = state.store.ensure_pa_project(&cwd)?;
    let session = state.store.create_session(
        &project.id,
        body.title.as_deref().unwrap_or("New chat"),
        &new_session_provider(&state, body.provider.as_deref()),
        body.model.as_deref().unwrap_or("auto"),
    )?;
    Ok((StatusCode::CREATED, Json(json!({ "session": session }))))
}

fn validate_project_cwd(cwd: &str) -> Result<String, ApiError> {
    let raw = cwd.trim();
    let sanitized = pa_plugin_api::sanitize_agent_cwd(raw);
    if sanitized != raw {
        tracing::warn!(
            "remapping agent cwd away from discontinued PA tree: {raw} → {sanitized}"
        );
    }
    pa_plugin_api::validate_project_cwd(raw).map_err(ApiError::bad)
}

fn require_valid_project_cwd(raw_cwd: &str) -> Result<String, ApiError> {
    let cwd = validate_project_cwd(raw_cwd).unwrap_or_else(|_| {
        tracing::warn!("rejecting stale/sensitive project cwd {raw_cwd}");
        String::new()
    });
    if cwd.is_empty() {
        return Err(ApiError::bad(
            "project cwd is invalid or sensitive; edit the project path",
        ));
    }
    Ok(cwd)
}

/// True when `needle` appears as its own token (alphanumeric boundaries), not as a substring.
fn contains_word(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return false;
    }
    haystack
        .split(|c: char| !c.is_alphanumeric())
        .any(|w| w == needle)
}

fn match_project_heuristic(text: &str, projects: &[Value]) -> Option<String> {
    let lower = text.to_lowercase();
    let mut ranked: Vec<&Value> = projects.iter().collect();
    // Longer names first; among equal length prefer area=pa (live product).
    ranked.sort_by(|a, b| {
        let len = |p: &Value| {
            p.get("name")
                .and_then(|n| n.as_str())
                .map(|s| s.len())
                .unwrap_or(0)
        };
        let pa = |p: &Value| {
            p.get("area").and_then(|a| a.as_str()) == Some("pa")
                || p.get("cwd")
                    .and_then(|c| c.as_str())
                    .is_some_and(|c| c.ends_with("/repos/pa-core"))
        };
        len(b)
            .cmp(&len(a))
            .then_with(|| pa(b).cmp(&pa(a)))
    });
    for project in &ranked {
        let id = project.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if id.is_empty() {
            continue;
        }
        if let Some(name) = project.get("name").and_then(|n| n.as_str()) {
            let name_l = name.to_lowercase();
            // Short names ("PA", "dna") must be whole tokens — otherwise "pa" matches "path".
            if name_l.len() >= 2 && contains_word(&lower, &name_l) {
                return Some(id.to_string());
            }
        }
        if let Some(cwd) = project.get("cwd").and_then(|c| c.as_str()) {
            let folder = std::path::Path::new(cwd)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_lowercase();
            // Never match the legacy archive folder name as a live project.
            if folder.starts_with("pa-legacy") {
                continue;
            }
            if folder.len() >= 3 && contains_word(&lower, &folder) {
                return Some(id.to_string());
            }
        }
    }
    // Area / plugin word only when exactly one project carries that area.
    let mut by_area: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    for project in projects {
        let area = project
            .get("area")
            .and_then(|a| a.as_str())
            .unwrap_or("")
            .trim()
            .to_lowercase();
        if area.is_empty() {
            continue;
        }
        if let Some(id) = project.get("id").and_then(|v| v.as_str()) {
            by_area.entry(area).or_default().push(id.to_string());
        }
    }
    for (area, ids) in by_area {
        if ids.len() != 1 {
            continue;
        }
        let padded = format!(" {} ", lower);
        let needle = format!(" {area} ");
        if padded.contains(&needle) {
            return Some(ids[0].clone());
        }
    }
    None
}

fn maybe_attach_project_sync(state: &AppState, session_id: &str, text: &str) {
    let Ok(true) = state.store.needs_project(session_id) else {
        return;
    };
    let Ok(catalog) = state.store.project_match_memory() else {
        return;
    };
    let Some(project_id) = match_project_heuristic(text, &catalog) else {
        return;
    };
    if let Ok(session) = state.store.set_session_project(session_id, &project_id) {
        let state_bg = state.clone();
        let sid = session_id.to_string();
        tokio::spawn(async move {
            state_bg
                .publish(&sid, json!({ "type": "session", "session": session }))
                .await;
        });
    }
}

#[derive(Deserialize)]
pub struct AfterQuery {
    after: Option<i64>,
}

async fn list_messages(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<AfterQuery>,
) -> Result<Json<Value>, ApiError> {
    let after = q.after.unwrap_or(0);
    let session = state.store.get_session(&id)?;
    let messages = state.store.list_messages(&id, after)?;
    let public: Vec<Value> = messages.iter().map(public_message).collect();
    let turn = state.store.get_current_turn(&id).ok().flatten();
    let event_seq = state.event_seq(&id).await;
    let working = session.turn_state != "idle";
    Ok(Json(json!({
        "session": session,
        "messages": public,
        "turn": turn,
        "eventSeq": event_seq,
        "working": working,
    })))
}

async fn session_snapshot(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(session_snapshot_json(&state, &id).await?))
}

async fn session_snapshot_json(state: &AppState, id: &str) -> Result<Value, ApiError> {
    let session = state.store.get_session(id)?;
    let messages: Vec<Value> = state
        .store
        .list_messages(id, 0)?
        .iter()
        .map(public_message)
        .collect();
    let turn = state.store.get_current_turn(id).ok().flatten();
    let event_seq = state.event_seq(id).await;
    let working = session.turn_state != "idle";
    Ok(json!({
        "session": session,
        "messages": messages,
        "turn": turn,
        "eventSeq": event_seq,
        "sync": "snapshot",
        "working": working,
    }))
}

/// Flatten stored message + meta into the phone-facing shape (status / thought / timeline).
fn public_message(msg: &Message) -> Value {
    let meta = msg.meta.clone().unwrap_or(Value::Null);
    let status = meta
        .get("status")
        .and_then(|s| s.as_str())
        .unwrap_or(if msg.direction == "agent" { "done" } else { "" })
        .to_string();
    let thought = meta
        .get("thought")
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string();
    let timeline = meta
        .get("timeline")
        .cloned()
        .unwrap_or(Value::Array(vec![]));
    let files = meta
        .get("files")
        .cloned()
        .unwrap_or(Value::Array(vec![]));
    let complete = status != "working";
    let mut out = json!({
        "id": msg.id,
        "session_id": msg.session_id,
        "ts": msg.ts,
        "direction": msg.direction,
        "kind": msg.kind,
        "body": msg.body,
        "thought": thought,
        "status": status,
        "timeline": timeline,
        "files": files,
        "meta": meta,
    });
    if msg.direction == "agent" {
        let steps = timeline
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let kind = item.get("kind")?.as_str()?;
                if kind == "tool" || kind == "plan" {
                    Some(item.clone())
                } else {
                    None
                }
            })
            .collect::<Vec<_>>();
        out["presentation"] = json!({
            "answer": if complete { &msg.body } else { "" },
            "steps": steps,
            "complete": complete,
        });
    }
    out
}

/// Buffer one verbatim event for the audit log; flush at 32 pending events.
fn audit_push(store: &Store, buf: &Arc<std::sync::Mutex<Vec<(String, String, String, Value)>>>, session_id: &str, turn_id: &str, ty: &str, event: &Value) {
    if let Ok(mut g) = buf.lock() {
        g.push((session_id.to_string(), turn_id.to_string(), ty.to_string(), event.clone()));
        if g.len() >= 32 {
            drop(g);
            flush_audit(store, buf);
        }
    }
}

/// Drain the audit buffer into one transaction. Best-effort.
fn flush_audit(store: &Store, buf: &Arc<std::sync::Mutex<Vec<(String, String, String, Value)>>>) {
    let drained: Vec<(String, String, String, Value)> = match buf.lock() {
        Ok(mut g) => std::mem::take(&mut *g),
        Err(_) => return,
    };
    if drained.is_empty() {
        return;
    }
    // A buffer belongs to one turn in practice; fall back to per-turn groups.
    let mut groups: std::collections::HashMap<(String, String), Vec<(String, Value)>> = std::collections::HashMap::new();
    for (session_id, turn_id, ty, payload) in drained {
        groups.entry((session_id, turn_id)).or_default().push((ty, payload));
    }
    for ((session_id, turn_id), events) in groups {
        let _ = store.append_turn_events(&session_id, &turn_id, &events);
    }
}

/// Record a tool phase into the structured audit table (full args/output).
/// Best-effort: never fails the turn.
fn audit_tool_event(state: &AppState, session_id: &str, turn_id: &str, event: &Value, outputs: &std::sync::Mutex<std::collections::HashMap<String, String>>) {
    let phase = event.get("phase").and_then(|p| p.as_str()).unwrap_or("");
    let call_id = event.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let tool_name = event.get("toolType").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
    match phase {
        "started" => { let _ = state.store.tool_call_started(turn_id, session_id, call_id, tool_name, event.get("args")); }
        "output" => {
            if let Some(text) = event.get("text").and_then(|v| v.as_str()) {
                if let Ok(mut acc) = outputs.lock() { acc.entry(call_id.to_string()).or_default().push_str(text); }
            }
        }
        "completed" => {
            let streamed = outputs.lock().ok().and_then(|mut acc| acc.remove(call_id));
            let full = event.get("result").and_then(|v| v.as_str()).map(str::to_string).or(streamed).filter(|s| !s.is_empty());
            let _ = state.store.tool_call_completed(turn_id, call_id, tool_name, event.get("args"), event.get("isError").and_then(|v| v.as_bool()).unwrap_or(false), full.as_deref());
        }
        _ => {}
    }
}

fn apply_timeline_tool(timeline: &mut Vec<Value>, event: &Value) {
    let phase = event.get("phase").and_then(|p| p.as_str()).unwrap_or("");
    let tool_id = event.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let title = event
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("tool")
        .to_string();
    let detail = event
        .get("detail")
        .or_else(|| event.get("text"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let status = if phase == "completed" { "done" } else { "running" };

    if phase == "output" && !detail.is_empty() {
        for item in timeline.iter_mut().rev() {
            let same = item.get("kind").and_then(|k| k.as_str()) == Some("tool")
                && (tool_id.is_empty()
                    || item.get("id").and_then(|i| i.as_str()) == Some(tool_id));
            if same {
                let prev = item
                    .get("detail")
                    .and_then(|d| d.as_str())
                    .unwrap_or("")
                    .to_string();
                let merged = format!("{prev}{detail}");
                let clipped: String = merged.chars().rev().take(8000).collect::<String>().chars().rev().collect();
                item["detail"] = json!(clipped);
                return;
            }
        }
        return;
    }

    let mut updated = false;
    if !tool_id.is_empty() {
        for item in timeline.iter_mut().rev() {
            if item.get("kind").and_then(|k| k.as_str()) == Some("tool")
                && item.get("id").and_then(|i| i.as_str()) == Some(tool_id)
            {
                item["title"] = json!(title);
                if !detail.is_empty() {
                    item["detail"] = json!(detail);
                }
                item["status"] = json!(status);
                updated = true;
                break;
            }
        }
    }
    if !updated {
        timeline.push(json!({
            "kind": "tool",
            "id": tool_id,
            "title": title,
            "detail": detail,
            "status": status,
        }));
    }

    if phase == "completed" {
        if let Some(plan) = event.get("plan").and_then(|p| p.as_str()).map(str::trim) {
            if !plan.is_empty() {
                timeline.retain(|item| item.get("kind").and_then(|k| k.as_str()) != Some("plan"));
                timeline.push(json!({
                    "kind": "plan",
                    "id": if tool_id.is_empty() { "plan" } else { tool_id },
                    "title": "Plan",
                    "text": plan,
                    "status": "done",
                }));
            }
        }
    }
}

async fn publish_agent_message(state: &AppState, session_id: &str, message_id: i64, busy: bool) {
    if let Ok(msg) = state.store.get_message(message_id) {
        let public = public_message(&msg);
        state
            .publish(
                session_id,
                json!({
                    "type": "message",
                    "message": public,
                    "busy": busy,
                    "working": busy,
                }),
            )
            .await;
    }
}

async fn maybe_name_session(state: &AppState, session_id: &str, text: &str) {
    let needs_title = state.store.needs_title(session_id).unwrap_or(false);
    let needs_project = state.store.needs_project(session_id).unwrap_or(false);
    if !needs_title && !needs_project {
        return;
    }
    if needs_title {
        let fallback = title_from_message(text);
        if fallback != "New chat" {
            if let Ok(session) = state.store.set_session_title(session_id, &fallback) {
                state
                    .publish(
                        session_id,
                        json!({ "type": "session", "session": session }),
                    )
                    .await;
            }
        }
    }
}

#[derive(Deserialize)]
pub struct SendBody {
    text: String,
}

#[derive(Deserialize)]
pub struct VoiceBody {
    audio: String,
    format: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct VoiceQuery {
    format: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct AttachmentQuery {
    filename: Option<String>,
}

fn safe_attachment_name(raw: &str) -> String {
    let leaf = std::path::Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .trim();
    let cleaned: String = leaf
        .chars()
        .map(|c| match c {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '.' | '-' | '_' => c,
            _ => '-',
        })
        .collect();
    let trimmed = cleaned.trim_matches('-').trim_matches('.');
    if trimmed.is_empty() {
        "file.bin".into()
    } else {
        trimmed.chars().take(120).collect()
    }
}

fn attachment_kind(mime: &str, name: &str) -> &'static str {
    let mime = mime.to_ascii_lowercase();
    let name = name.to_ascii_lowercase();
    if mime.starts_with("image/") || name.ends_with(".png") || name.ends_with(".jpg")
        || name.ends_with(".jpeg") || name.ends_with(".gif") || name.ends_with(".webp")
        || name.ends_with(".heic") || name.ends_with(".bmp")
    {
        return "image";
    }
    if mime.starts_with("video/")
        || name.ends_with(".mp4")
        || name.ends_with(".mov")
        || name.ends_with(".webm")
        || name.ends_with(".m4v")
    {
        return "video";
    }
    "file"
}

/// Download an agent-delivered file for this session (`Content-Disposition: attachment`).
async fn session_file_download(
    State(state): State<AppState>,
    Path((id, file_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let _session = state.store.get_session(&id)?;
    let (path, name) = resolve_download(&state.config.state_dir, &id, &file_id)
        .await
        .map_err(|_| ApiError::not_found("file not found"))?;

    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|_| ApiError::not_found("file not found"))?;
    let mime = deliverables::mime_for_name(&name);

    let mut res = Response::new(Body::from(bytes));
    *res.status_mut() = StatusCode::OK;
    let headers = res.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&mime)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    let disposition = format!(
        "attachment; filename=\"{}\"; filename*=UTF-8''{}",
        name.replace('"', ""),
        urlencoding_format(&name)
    );
    if let Ok(v) = HeaderValue::from_str(&disposition) {
        headers.insert(header::CONTENT_DISPOSITION, v);
    }
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    Ok(res)
}

/// Save a raw photo/video/file into the session project's `.pa-uploads/`.
///
/// Response omits absolute host paths — only a project-relative `relativePath`
/// so the client/agent can open the file without learning `$HOME` layout.
async fn session_attachment(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<AttachmentQuery>,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    let headers = req.headers().clone();
    let body = axum::body::to_bytes(req.into_body(), VOICE_BODY_LIMIT)
        .await
        .map_err(|_| ApiError::payload_too_large("attachment is too large"))?;
    if body.is_empty() {
        return Err(ApiError::bad("attachment is empty"));
    }

    let mime = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .split(';')
        .next()
        .unwrap_or("application/octet-stream")
        .trim()
        .to_ascii_lowercase();

    let filename = query
        .filename
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("file.bin");
    let safe_name = safe_attachment_name(filename);
    let kind = attachment_kind(&mime, &safe_name);

    let session = state.store.get_session(&id)?;
    let project = state.store.get_project(&session.project_id)?;
    let cwd = require_valid_project_cwd(&project.cwd)?;
    let upload_dir = std::path::PathBuf::from(&cwd).join(".pa-uploads");
    tokio::fs::create_dir_all(&upload_dir)
        .await
        .map_err(|e| ApiError::bad(format!("could not create upload dir: {e}")))?;

    let stored_name = format!("{}-{}", Uuid::new_v4(), safe_name);
    let abs_path = upload_dir.join(&stored_name);
    tokio::fs::write(&abs_path, &body)
        .await
        .map_err(|e| ApiError::bad(format!("could not save attachment: {e}")))?;

    let relative = format!(".pa-uploads/{stored_name}");
    Ok(Json(json!({
        "ok": true,
        "name": safe_name,
        "relativePath": relative,
        "kind": kind,
        "mime": mime,
        "bytes": body.len(),
    })))
}

fn format_from_content_type(ct: &str) -> Option<String> {
    let base = ct.split(';').next()?.trim().to_ascii_lowercase();
    if base.contains("webm") {
        return Some("webm".into());
    }
    if base.contains("ogg") || base.contains("opus") {
        return Some("ogg".into());
    }
    if base.contains("mp4") || base.contains("m4a") || base.contains("aac") {
        return Some("m4a".into());
    }
    if base.contains("mpeg") || base.contains("mp3") {
        return Some("mp3".into());
    }
    if base.contains("wav") {
        return Some("wav".into());
    }
    if base.contains("caf") {
        return Some("caf".into());
    }
    None
}

fn content_type_for_format(format: &str) -> &'static str {
    match format {
        "webm" => "audio/webm",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "m4a" | "mp4" | "aac" => "audio/mp4",
        "mp3" | "mpeg" => "audio/mpeg",
        "wav" => "audio/wav",
        "caf" => "audio/x-caf",
        _ => "application/octet-stream",
    }
}

/// Accept raw audio bytes (preferred) or legacy `{ audio: base64, format }`.
async fn read_voice_audio(
    headers: &axum::http::HeaderMap,
    query: &VoiceQuery,
    body: axum::body::Bytes,
) -> Result<(Vec<u8>, String), ApiError> {
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let ct_base = ct.split(';').next().unwrap_or("").trim();

    if ct_base.starts_with("audio/") || ct_base == "application/octet-stream" {
        if body.is_empty() {
            return Err(ApiError::bad("audio is empty"));
        }
        let format = query
            .format
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase())
            .or_else(|| format_from_content_type(&ct))
            .unwrap_or_else(|| "webm".into());
        return Ok((body.to_vec(), format));
    }

    // Legacy JSON base64 body.
    let parsed: VoiceBody = serde_json::from_slice(&body)
        .map_err(|_| ApiError::bad("expected raw audio or JSON { audio, format }"))?;
    let audio = base64::engine::general_purpose::STANDARD
        .decode(parsed.audio.trim().as_bytes())
        .or_else(|_| {
            base64::engine::general_purpose::STANDARD_NO_PAD
                .decode(parsed.audio.trim().as_bytes())
        })
        .map_err(|_| ApiError::bad("audio must be base64"))?;
    if audio.is_empty() {
        return Err(ApiError::bad("audio is empty"));
    }
    let format = parsed
        .format
        .or_else(|| query.format.clone())
        .unwrap_or_else(|| "m4a".into());
    Ok((audio, format))
}

async fn session_voice(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<VoiceQuery>,
    req: Request,
) -> Result<Json<Value>, ApiError> {
    if !state.config.voice_enabled {
        return Err(ApiError::bad(
            "Voice is disabled. Set voice_enabled = true in ~/.config/pa/config.toml (PA shell reflects the same flag; PA Host is optional).",
        ));
    }
    let _ = state.store.get_session(&id)?;
    let headers = req.headers().clone();
    let body = axum::body::to_bytes(req.into_body(), VOICE_BODY_LIMIT)
        .await
        .map_err(|_| ApiError::payload_too_large("voice recording is too large"))?;
    let (audio, format) = read_voice_audio(&headers, &query, body).await?;

    // Same no-follow client as plugin proxies — do not chase redirects with audio.
    let client = crate::proxy::upstream_proxy_client();
    let url = format!(
        "{}/api/transcribe?format={}",
        state.config.plugin_api_url.trim_end_matches('/'),
        urlencoding_format(&format),
    );
    let upstream = client
        .post(url)
        .header(header::CONTENT_TYPE, content_type_for_format(&format))
        .body(audio)
        .send()
        .await
        .map_err(|e| {
            ApiError::bad_gateway(format!(
                "voice transcription unavailable: plugin-api at {} did not respond ({e}). \
                 Voice needs plugin-api running (see scripts/ensure-pa-server.sh / PA Host); \
                 set voice_enabled = false until it is installed.",
                state.config.plugin_api_url
            ))
        })?;
    let status = upstream.status();
    if status.is_redirection() {
        return Err(ApiError::bad(
            "transcription upstream returned a redirect; refusing to follow",
        ));
    }
    let val: Value = upstream.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(ApiError::bad(
            val.get("error")
                .and_then(|e| e.as_str())
                .unwrap_or("transcription failed"),
        ));
    }
    let text = val
        .get("text")
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return Err(ApiError::bad("No speech detected"));
    }
    Ok(Json(json!({
        "ok": true,
        "text": text,
    })))
}

fn urlencoding_format(format: &str) -> String {
    format
        .chars()
        .map(|c| match c {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '-' | '_' | '.' => c.to_string(),
            _ => format!("%{:02X}", c as u8),
        })
        .collect()
}

async fn send_message(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<SendBody>,
) -> Result<Json<Value>, ApiError> {
    let text = body.text.trim().to_string();
    if text.is_empty() {
        return Err(ApiError::bad("text required"));
    }
    let _session = state.store.get_session(&id)?;
    let turn_id = Uuid::new_v4().to_string();
    if !state.store.claim_turn(&id, &turn_id)? {
        let mut snapshot = session_snapshot_json(&state, &id).await?;
        if let Some(obj) = snapshot.as_object_mut() {
            obj.insert(
                "error".into(),
                json!("session already has an active turn"),
            );
        }
        return Err(ApiError::conflict(
            "session already has an active turn",
            snapshot,
        ));
    }

    let user_msg = match state
        .store
        .add_message(&id, "user", &text, Some("text"), None)
    {
        Ok(msg) => msg,
        Err(err) => {
            let _ = state.store.finish_turn(&id, &turn_id, "failed", Some(&err.to_string()));
            return Err(err.into());
        }
    };
    state
        .publish(
            &id,
            json!({ "type": "message", "message": public_message(&user_msg) }),
        )
        .await;
    maybe_attach_project_sync(&state, &id, &text);
    maybe_name_session(&state, &id, &text).await;

    let session = state.store.get_session(&id)?;
    let project = state.store.get_project(&session.project_id)?;

    let agent_meta = json!({
        "status": "working",
        "source": "runtime",
        "turnId": turn_id,
        "timeline": []
    });
    let agent_msg = match state.store.add_message(
        &id,
        "agent",
        "",
        Some("reply"),
        Some(&agent_meta),
    ) {
        Ok(msg) => msg,
        Err(err) => {
            let _ = state.store.finish_turn(&id, &turn_id, "failed", Some(&err.to_string()));
            return Err(err.into());
        }
    };
    state
        .publish(
            &id,
            json!({
                "type": "message",
                "message": public_message(&agent_msg),
                "busy": true,
                "working": true,
                "turnId": turn_id,
            }),
        )
        .await;

    let memory_pack = state.store.memory_pack_for_project(&project.id)?;
    let state_bg = state.clone();
    let session_id = id.clone();
    let agent_msg_id = agent_msg.id;
    let cwd = require_valid_project_cwd(&project.cwd)?;
    let provider = session.provider.clone();
    let model = session.model.clone();
    let resume = session.harness_agent_id.clone();
    let user_text = text.clone();
    let turn_id_bg = turn_id.clone();

    tokio::spawn(async move {
        if let Err(err) = run_turn_job(
            state_bg,
            session_id,
            turn_id_bg,
            agent_msg_id,
            cwd,
            provider,
            model,
            resume,
            user_text.clone(),
            memory_pack,
            project.id,
            project.name,
            user_text,
            TurnSeed::default(),
        )
        .await
        {
            tracing::error!("turn failed: {err:#}");
        }
    });

    let session = state.store.get_session(&id)?;
    Ok(Json(json!({
        "ok": true,
        "userMessage": public_message(&user_msg),
        "agentMessage": public_message(&agent_msg),
        "session": session,
        "turnId": turn_id,
        "text": text,
        "working": true,
    })))
}

#[derive(Default)]
struct TurnSeed {
    body: String,
    thought: String,
    timeline: Vec<Value>,
}

/// Resume a Cursor agent after `ensure-pa-server.sh --restart` killed its run.
pub(crate) async fn continue_after_stack_restart(
    state: AppState,
    spec: ResumeSpec,
) -> anyhow::Result<()> {
    let session_id = spec.session_id.clone();
    let session = state.store.get_session(&session_id)?;
    let turn_id = session
        .current_turn_id
        .clone()
        .or(spec.turn_id.clone())
        .ok_or_else(|| anyhow::anyhow!("session {session_id} has no current turn"))?;
    if !state.store.is_current_turn(&session_id, &turn_id)? {
        anyhow::bail!("turn {turn_id} is no longer current");
    }
    let _ = state.store.set_session_agent(&session_id, &spec.agent_id);
    let _ = state.store.touch_turn(&turn_id);

    let project = state.store.get_project(&session.project_id)?;
    let raw_cwd = spec.cwd.as_deref().unwrap_or(&project.cwd);
    let cwd = match validate_project_cwd(raw_cwd) {
        Ok(c) => c,
        Err(err) => {
            tracing::warn!("resume rejected invalid cwd {raw_cwd}: {err:?}");
            let _ = state
                .store
                .finish_turn(&session_id, &turn_id, "error", Some("invalid project cwd"));
            return Ok(());
        }
    };
    let provider = spec
        .provider
        .clone()
        .unwrap_or_else(|| session.provider.clone());
    let model = spec.model.clone().unwrap_or_else(|| session.model.clone());
    let memory_pack = state.store.memory_pack_for_project(&project.id)?;
    let digest_user = state
        .store
        .last_user_text(&session_id)?
        .unwrap_or_else(|| "Continue after stack restart.".into());

    let mut working = state.store.working_agent_message(&session_id)?;
    if working.is_none() {
        let meta = json!({
            "status": "working",
            "source": "runtime",
            "turnId": turn_id,
            "timeline": [],
            "restartResume": true,
        });
        working = Some(state.store.add_message(
            &session_id,
            "agent",
            "",
            Some("reply"),
            Some(&meta),
        )?);
    }
    let agent_msg = working.expect("working agent message");
    let mut meta = agent_msg.meta.clone().unwrap_or_else(|| json!({}));
    let thought = meta
        .get("thought")
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string();
    let mut timeline = meta
        .get("timeline")
        .and_then(|t| t.as_array())
        .cloned()
        .unwrap_or_default();
    for item in &mut timeline {
        if item.get("status").and_then(|s| s.as_str()) == Some("running") {
            item["status"] = json!("done");
        }
    }
    timeline.push(json!({
        "kind": "tool",
        "id": "restart-resume",
        "title": "resumed after stack restart",
        "detail": spec.agent_id,
        "status": "done",
    }));
    if let Some(obj) = meta.as_object_mut() {
        obj.insert("status".into(), json!("working"));
        obj.insert("turnId".into(), json!(turn_id.clone()));
        obj.insert("thought".into(), json!(thought.clone()));
        obj.insert("timeline".into(), json!(timeline.clone()));
        obj.insert("restartResume".into(), json!(true));
    }
    let _ = state
        .store
        .update_message_body_meta(agent_msg.id, &agent_msg.body, Some(&meta));
    publish_agent_message(&state, &session_id, agent_msg.id, true).await;
    state
        .publish(
            &session_id,
            json!({
                "type": "started",
                "turnId": turn_id,
                "working": true,
                "busy": true,
                "resumedAfterRestart": true,
            }),
        )
        .await;

    run_turn_job(
        state,
        session_id,
        turn_id,
        agent_msg.id,
        cwd,
        provider,
        model,
        Some(spec.agent_id),
        pending_resume::CONTINUE_PROMPT.to_string(),
        memory_pack,
        project.id,
        project.name,
        digest_user,
        TurnSeed {
            body: agent_msg.body,
            thought,
            timeline,
        },
    )
    .await
}

async fn run_turn_job(
    state: AppState,
    session_id: String,
    turn_id: String,
    agent_msg_id: i64,
    cwd: String,
    provider: String,
    model: String,
    resume: Option<String>,
    user_text: String,
    memory_pack: Value,
    project_id: String,
    project_name: String,
    digest_user: String,
    seed: TurnSeed,
) -> anyhow::Result<()> {
    let ensure = state
        .sidecar
        .ensure_session(
            &session_id,
            &cwd,
            &provider,
            &model,
            resume.as_deref(),
        )
        .await;
    let mut agent_id = resume.clone();
    match ensure {
        Ok(val) => {
            if let Some(aid) = val
                .get("agentId")
                .or_else(|| val.get("agent").and_then(|a| a.get("agentId")))
                .and_then(|v| v.as_str())
            {
                agent_id = Some(aid.to_string());
                let _ = state.store.set_session_agent(&session_id, aid);
            }
        }
        Err(err) => {
            finalize_failed(
                &state,
                &session_id,
                &turn_id,
                agent_msg_id,
                &format!("Could not start agent: {err}"),
            )
            .await;
            return Ok(());
        }
    }

    let body_acc = Arc::new(std::sync::Mutex::new(seed.body));
    let thought_acc = Arc::new(std::sync::Mutex::new(seed.thought));
    let timeline_acc = Arc::new(std::sync::Mutex::new(seed.timeline));
    // Full tool output accumulated for the audit log (display timeline stays truncated).
    let tool_outputs_acc: Arc<std::sync::Mutex<std::collections::HashMap<String, String>>> =
        Arc::new(std::sync::Mutex::new(std::collections::HashMap::new()));
    // Audit events are buffered here and flushed in batches off the hot
    // path: writing + gzip + commit per thinking delta stalled the stream.
    let audit_buf: Arc<std::sync::Mutex<Vec<(String, String, String, Value)>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let state_c = state.clone();
    let sid = session_id.clone();
    let tid = turn_id.clone();
    let cwd_c = cwd.clone();
    let agent_id_arc = Arc::new(std::sync::Mutex::new(agent_id.clone()));
    let digest_user_c = digest_user.clone();
    let project_id_c = project_id.clone();
    let project_name_c = project_name.clone();
    // Subtract a small skew so files written at turn start are included.
    let harvest_since = SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(2))
        .unwrap_or(SystemTime::UNIX_EPOCH);

    // Audit snapshot of what the agent is given.
    let _ = state.store.append_turn_event(&session_id, &turn_id, "turn_started", &json!({"type": "turn_started", "turnId": turn_id, "sessionId": session_id, "provider": provider, "model": model, "cwd": cwd, "memoryPack": memory_pack}));
    // Periodically flush buffered audit events while the turn streams.
    let flusher_store = state.store.clone();
    let flusher_buf = audit_buf.clone();
    let flusher = tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(250));
        loop {
            tick.tick().await;
            flush_audit(&flusher_store, &flusher_buf);
        }
    });
    let result = state
        .sidecar
        .run_turn(
            &session_id,
            &turn_id,
            &user_text,
            Some(&memory_pack),
            |event| {
                let state = state_c.clone();
                let sid = sid.clone();
                let tid = tid.clone();
                let cwd = cwd_c.clone();
                let body_acc = body_acc.clone();
                let thought_acc = thought_acc.clone();
                let timeline_acc = timeline_acc.clone();
                let tool_outputs_acc = tool_outputs_acc.clone();
                let audit_buf = audit_buf.clone();
                let agent_id_arc = agent_id_arc.clone();
                let user_text = digest_user_c.clone();
                let project_id = project_id_c.clone();
                let project_name = project_name_c.clone();
                async move {
                    let ty = event.get("type").and_then(|t| t.as_str()).unwrap_or("");
                    // Audit log: buffer verbatim event (flushed in batches);
                    // terminal events flush immediately. Best-effort only.
                    audit_push(&state.store, &audit_buf, &sid, &tid, ty, &event);
                    if ty == "done" || ty == "error" {
                        flush_audit(&state.store, &audit_buf);
                    }
                    if let Some(aid) = event.get("agentId").and_then(|v| v.as_str()) {
                        let _ = state.store.set_session_agent(&sid, aid);
                        if let Ok(mut g) = agent_id_arc.lock() {
                            *g = Some(aid.to_string());
                        }
                    }

                    let current = || {
                        state
                            .store
                            .is_current_turn(&sid, &tid)
                            .unwrap_or(false)
                    };

                    let persist_working = |status: &str| {
                        if !current() {
                            return false;
                        }
                        let _ = state.store.touch_turn(&tid);
                        let thought = thought_acc.lock().map(|g| g.clone()).unwrap_or_default();
                        let body = body_acc.lock().map(|g| g.clone()).unwrap_or_default();
                        let timeline = timeline_acc.lock().map(|g| g.clone()).unwrap_or_default();
                        let meta = json!({
                            "status": status,
                            "source": "runtime",
                            "turnId": tid,
                            "thought": thought,
                            "timeline": timeline,
                        });
                        let _ = state.store.update_message_body_meta(
                            agent_msg_id,
                            &body,
                            Some(&meta),
                        );
                        true
                    };

                    match ty {
                        "thinking" => {
                            if let Some(t) = event.get("text").and_then(|v| v.as_str()) {
                                if let Ok(mut g) = thought_acc.lock() {
                                    g.push_str(t);
                                }
                            }
                            if persist_working("working") {
                                publish_agent_message(&state, &sid, agent_msg_id, true).await;
                            }
                        }
                        "tool" => {
                            if let Ok(mut g) = timeline_acc.lock() {
                                apply_timeline_tool(&mut g, &event);
                            }
                            audit_tool_event(&state, &sid, &tid, &event, &tool_outputs_acc);
                            if persist_working("working") {
                                publish_agent_message(&state, &sid, agent_msg_id, true).await;
                            }
                        }
                        "message" => {
                            if let Some(t) = event
                                .get("text")
                                .or_else(|| event.get("body"))
                                .and_then(|v| v.as_str())
                            {
                                if let Ok(mut g) = body_acc.lock() {
                                    g.push_str(t);
                                }
                            }
                            if persist_working("working") {
                                publish_agent_message(&state, &sid, agent_msg_id, true).await;
                            }
                        }
                        "started" => {
                            if current() {
                                let _ = state.store.mark_turn_running(&sid, &tid);
                                if let Some(run) = event
                                    .get("runId")
                                    .or_else(|| event.get("providerRunId"))
                                    .and_then(|v| v.as_str())
                                {
                                    let _ = state.store.set_provider_run_id(&tid, run);
                                }
                                state
                                    .publish(
                                        &sid,
                                        json!({ "type": "started", "turnId": tid, "working": true, "busy": true }),
                                    )
                                    .await;
                            }
                        }
                        "ping" => {
                            if current() {
                                let _ = state.store.touch_turn(&tid);
                                state
                                    .publish(&sid, json!({ "type": "ping", "turnId": tid }))
                                    .await;
                            }
                        }
                        "done" => {
                            if !current() {
                                return Ok(());
                            }
                            let mut final_body =
                                body_acc.lock().map(|g| g.clone()).unwrap_or_default();
                            if final_body.is_empty() {
                                final_body = event
                                    .get("text")
                                    .or_else(|| event.get("body"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("Done.")
                                    .to_string();
                            }
                            let thought = thought_acc.lock().map(|g| g.clone()).unwrap_or_default();
                            let timeline =
                                timeline_acc.lock().map(|g| g.clone()).unwrap_or_default();
                            let files = match harvest_pa_out(
                                &state.config.state_dir,
                                &sid,
                                &cwd,
                                harvest_since,
                            )
                            .await
                            {
                                Ok(f) => f,
                                Err(err) => {
                                    tracing::warn!("pa-out harvest failed: {err:#}");
                                    vec![]
                                }
                            };
                            let meta = json!({
                                "status": "done",
                                "source": "runtime",
                                "turnId": tid,
                                "thought": thought,
                                "timeline": timeline,
                                "files": files,
                            });
                            let _ = state.store.update_message_body_meta(
                                agent_msg_id,
                                &final_body,
                                Some(&meta),
                            );
                            if !state
                                .store
                                .finish_turn(&sid, &tid, "terminal", None)
                                .unwrap_or(false)
                            {
                                return Ok(());
                            }
                            publish_agent_message(&state, &sid, agent_msg_id, false).await;
                            let session = state.store.get_session(&sid).ok();
                            state
                                .publish(
                                    &sid,
                                    json!({
                                        "type": "done",
                                        "turnId": tid,
                                        "busy": false,
                                        "working": false,
                                        "messageId": agent_msg_id,
                                        "body": final_body,
                                        "session": session,
                                    }),
                                )
                                .await;
                            let harness_agent_id =
                                agent_id_arc.lock().ok().and_then(|g| g.clone());
                            let digest = Digest {
                                id: Uuid::new_v4().to_string(),
                                session_id: sid.clone(),
                                project_id: project_id.clone(),
                                title: truncate(&user_text, 80),
                                body: truncate(&final_body, 600),
                                ts: chrono::Utc::now().to_rfc3339(),
                                harness_agent_id,
                            };
                            let _ = state.store.add_digest(&digest);
                            let summary = format!(
                                "Last: {}\n→ {}",
                                truncate(&user_text, 120),
                                truncate(&final_body, 240)
                            );
                            let _ = state.store.upsert_project_card(
                                &project_id,
                                &project_name,
                                &summary,
                            );
                        }
                        "error" => {
                            if !current() {
                                return Ok(());
                            }
                            let err = event
                                .get("error")
                                .and_then(|v| v.as_str())
                                .unwrap_or("Agent error");
                            finalize_failed(&state, &sid, &tid, agent_msg_id, err).await;
                        }
                        _ => {}
                    }
                    Ok(())
                }
            },
        )
        .await;
    flusher.abort();
    flush_audit(&state.store, &audit_buf);

    if let Err(err) = result {
        finalize_failed(
            &state,
            &session_id,
            &turn_id,
            agent_msg_id,
            &err.to_string(),
        )
        .await;
    }
    Ok(())
}

async fn finalize_failed(
    state: &AppState,
    session_id: &str,
    turn_id: &str,
    agent_msg_id: i64,
    err: &str,
) {
    let prior = state.store.get_message(agent_msg_id).ok();
    let timeline = prior
        .as_ref()
        .and_then(|m| m.meta.as_ref())
        .and_then(|meta| meta.get("timeline").cloned())
        .unwrap_or(Value::Array(vec![]));
    let thought = prior
        .as_ref()
        .and_then(|m| m.meta.as_ref())
        .and_then(|meta| meta.get("thought").and_then(|t| t.as_str()).map(str::to_string))
        .unwrap_or_default();
    let meta = json!({
        "status": "failed",
        "source": "runtime",
        "turnId": turn_id,
        "error": err,
        "thought": thought,
        "timeline": timeline,
    });
    let _ = state
        .store
        .update_message_body_meta(agent_msg_id, err, Some(&meta));
    if !state
        .store
        .finish_turn(session_id, turn_id, "failed", Some(err))
        .unwrap_or(false)
    {
        return;
    }
    publish_agent_message(state, session_id, agent_msg_id, false).await;
    let session = state.store.get_session(session_id).ok();
    state
        .publish(
            session_id,
            json!({
                "type": "error",
                "turnId": turn_id,
                "busy": false,
                "working": false,
                "error": err,
                "messageId": agent_msg_id,
                "session": session,
            }),
        )
        .await;
}

fn truncate(s: &str, n: usize) -> String {
    let mut t = s.chars().take(n).collect::<String>();
    if s.chars().count() > n {
        t.push('…');
    }
    t
}

#[derive(Deserialize, Default)]
struct EventsQuery {
    after: Option<u64>,
}

fn sse_event(event: SequencedEvent) -> Event {
    Event::default()
        .id(event.seq.to_string())
        .data(event.payload.to_string())
}

#[derive(Debug, Deserialize)]
struct AuditQuery {
    after: Option<i64>,
    limit: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct AuditExportQuery {
    session_id: Option<String>,
    turn_id: Option<String>,
    format: Option<String>,
}

fn require_trusted_local(req: &Request) -> Result<(), ApiError> {
    if is_trusted_local_open(req) {
        Ok(())
    } else {
        Err(ApiError::forbidden("audit access is local-only"))
    }
}

async fn audit_stats(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    let stats = state.store.audit_stats()?;
    Ok(Json(json!({ "auditEvents": stats.audit_events, "toolCalls": stats.tool_calls, "auditGzippedBytes": stats.audit_gzipped_bytes })))
}

async fn turn_audit(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<AuditQuery>,
) -> Result<Json<Value>, ApiError> {
    let events = state.store.list_turn_events(&id, q.after.unwrap_or(0), q.limit.unwrap_or(500))?;
    let tool_calls = state.store.list_tool_calls(&id)?;
    Ok(Json(json!({ "turnId": id, "events": events, "toolCalls": tool_calls })))
}

async fn audit_export(
    State(state): State<AppState>,
    Query(q): Query<AuditExportQuery>,
    req: Request,
) -> Result<Response, ApiError> {
    // Audit data is the full agent transcript: device-token auth (middleware)
    // plus a trusted-local check — never exposed over the tailnet.
    require_trusted_local(&req)?;
    let (events, tool_calls) = if let Some(turn_id) = &q.turn_id {
        (state.store.list_turn_events(turn_id, 0, i64::MAX)?, state.store.list_tool_calls(turn_id)?)
    } else if let Some(session_id) = &q.session_id {
        (state.store.list_turn_events_for_session(session_id, 0, i64::MAX)?, state.store.list_tool_calls_for_session(session_id)?)
    } else {
        return Err(ApiError::bad("session_id or turn_id required"));
    };
    let format = q.format.as_deref().unwrap_or("ndjson");
    let (body, content_type) = if format == "json" {
        (serde_json::to_string(&json!({ "events": events, "toolCalls": tool_calls }))?, "application/json")
    } else {
        let mut out = String::new();
        for e in &events { out.push_str(&serde_json::to_string(e)?); out.push('\n'); }
        for t in &tool_calls { out.push_str(&serde_json::to_string(&json!({ "toolCall": t }))?); out.push('\n'); }
        (out, "application/x-ndjson")
    };
    let mut resp = Response::new(Body::from(body));
    resp.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    resp.headers_mut().insert(header::CONTENT_DISPOSITION, HeaderValue::from_str(&format!("attachment; filename=pa-audit-{}.{}", q.turn_id.as_deref().or(q.session_id.as_deref()).unwrap_or("export"), if format == "json" { "json" } else { "ndjson" }))?);
    Ok(resp)
}

async fn session_events(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<EventsQuery>,
) -> Result<Sse<impl tokio_stream::Stream<Item = Result<Event, Infallible>>>, ApiError> {
    let _ = state.store.get_session(&id)?;
    let after = q.after.unwrap_or(0);
    let (mut replay, caught_up) = match state.replay_after(&id, after).await {
        Ok(events) => (
            events
                .into_iter()
                .map(|e| Ok(sse_event(e)))
                .collect::<Vec<_>>(),
            true,
        ),
        Err(gap) => (
            vec![Ok(Event::default().data(
                json!({
                    "type": "resync",
                    "oldest": gap.oldest,
                    "last": gap.last,
                })
                .to_string(),
            ))],
            false,
        ),
    };
    if caught_up {
        replay.push(Ok(Event::default().data(
            json!({ "type": "synchronized" }).to_string(),
        )));
    }
    let rx = state.subscribe(&id).await;
    let live = BroadcastStream::new(rx).filter_map(|msg| match msg {
        Ok(event) => Some(Ok(sse_event(event))),
        Err(_) => Some(Ok(Event::default().data(
            json!({ "type": "resync" }).to_string(),
        ))),
    });
    let stream = tokio_stream::iter(replay).chain(live);
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

async fn session_agent(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let session = state.store.get_session(&id)?;
    let live = state.sidecar.agent_meta(&id).await.unwrap_or(Value::Null);
    let live_provider = live
        .get("provider")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(session.provider.as_str());
    Ok(Json(json!({
        "sessionId": session.id,
        "harnessAgentId": session.harness_agent_id,
        "turnState": session.turn_state,
        "provider": session.provider,
        "model": session.model,
        "live": live,
        "hint": format!(
            "Open this agent id in {live_provider} locally to inspect or continue the real conversation."
        ),
    })))
}

async fn cancel_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let _ = state.store.get_session(&id)?;
    let _ = state.sidecar.cancel(&id).await;
    let _ = state.store.cancel_open_turns(&id);
    let cancelled = state
        .store
        .finalize_working_messages(&id, "cancelled")
        .unwrap_or_default();
    for msg in &cancelled {
        publish_agent_message(&state, &id, msg.id, false).await;
    }
    let session = state.store.get_session(&id)?;
    let messages: Vec<Value> = cancelled.iter().map(public_message).collect();
    state
        .publish(
            &id,
            json!({
                "type": "cancelled",
                "busy": false,
                "working": false,
                "session": session,
                "messages": messages,
            }),
        )
        .await;
    Ok(Json(json!({
        "ok": true,
        "working": false,
        "session": session,
        "messages": messages,
    })))
}

#[cfg(test)]
mod cwd_tests {
    use super::validate_project_cwd;

    #[test]
    fn rejects_parent_segments() {
        let home = pa_plugin_api::home_dir();
        let sneaky = home.join("repos").join("..").join(".ssh");
        assert!(validate_project_cwd(sneaky.to_str().unwrap()).is_err());
    }

    #[test]
    fn rejects_outside_home() {
        assert!(validate_project_cwd("/etc").is_err());
    }
}
