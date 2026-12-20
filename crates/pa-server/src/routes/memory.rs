use crate::error::ApiError;
use crate::state::AppState;
use axum::{Json, extract::State};
use serde::Deserialize;
use serde_json::{json, Value};

pub async fn get_memory(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    let profile = state.store.get_profile()?;
    let cards = state.store.list_project_cards()?;
    let digests = state.store.list_digests(40)?;
    let projects: Vec<Value> = cards
        .into_iter()
        .map(|c| {
            json!({
                "id": c.project_id,
                "name": c.name,
                "summary": c.summary,
                "updated_at": c.updated_at,
            })
        })
        .collect();
    let digests: Vec<Value> = digests
        .into_iter()
        .map(|d| {
            json!({
                "id": d.id,
                "title": d.title,
                "body": d.body,
                "ts": d.ts,
                "session_id": d.session_id,
                "project_id": d.project_id,
                "harness_agent_id": d.harness_agent_id,
            })
        })
        .collect();
    Ok(Json(json!({
        "profile": profile.text,
        "updated_at": profile.updated_at,
        "projects": projects,
        "digests": digests,
    })))
}

#[derive(Deserialize)]
pub struct ProfileBody {
    text: String,
}

pub async fn put_profile(
    State(state): State<AppState>,
    Json(body): Json<ProfileBody>,
) -> Result<Json<Value>, ApiError> {
    let profile = state.store.set_profile(&body.text)?;
    Ok(Json(json!({ "ok": true, "profile": profile.text, "updated_at": profile.updated_at })))
}
