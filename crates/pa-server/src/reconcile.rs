use crate::pending_resume::{self, ResumeSpec};
use crate::state::AppState;
use crate::store::OpenAgentTurn;
use serde_json::json;
use std::collections::HashSet;
use std::time::Duration;

fn spec_from_open(row: OpenAgentTurn) -> ResumeSpec {
    ResumeSpec {
        session_id: row.session_id,
        agent_id: row.agent_id,
        turn_id: Some(row.turn_id),
        cwd: Some(row.cwd),
        provider: Some(row.provider),
        model: Some(row.model),
    }
}

/// Snapshot + cancel leftover sidecar work, then either resume Cursor agents
/// that were mid-turn at restart or mark those turns timed_out.
pub async fn boot_reconcile(state: &AppState) {
    let from_file = pending_resume::take(&state.config.state_dir).unwrap_or_default();
    let from_store = state
        .store
        .list_open_agent_turns()
        .unwrap_or_default()
        .into_iter()
        .map(spec_from_open)
        .collect::<Vec<_>>();
    let mut resume = pending_resume::merge_open_with_file(from_store, from_file);
    let now = chrono::Utc::now();
    resume.retain(|spec| {
        spec.valid()
            && pending_resume::should_auto_resume(&state.config.state_dir, &spec.session_id, now)
    });

    let keep: HashSet<String> = resume.iter().map(|s| s.session_id.clone()).collect();
    let open = state.store.list_open_turns().unwrap_or_default();
    for turn in &open {
        if keep.contains(&turn.session_id) {
            let _ = state.store.touch_turn(&turn.id);
            continue;
        }
        let _ = state.sidecar.cancel(&turn.session_id).await;
    }
    match state.store.timeout_all_open_turns_except(&keep) {
        Ok(n) if !n.is_empty() => {
            tracing::info!("boot: timed out {} orphaned turn(s)", n.len());
            for turn in n {
                publish_timeout(state, &turn.session_id, &turn.id).await;
            }
        }
        Err(err) => tracing::warn!("boot turn reconcile failed: {err:#}"),
        _ => {}
    }

    if resume.is_empty() {
        return;
    }

    tracing::info!("boot: will resume {} Cursor agent(s) after sidecar is up", resume.len());
    for spec in &resume {
        let _ = pending_resume::mark_auto_resume(&state.config.state_dir, &spec.session_id, now);
    }
    let state_bg = state.clone();
    tokio::spawn(async move {
        if !wait_sidecar(&state_bg).await {
            tracing::warn!(
                "boot: sidecar down; timing out {} resume candidate(s)",
                resume.len()
            );
            if let Ok(n) = state_bg.store.timeout_all_open_turns() {
                for turn in n {
                    publish_timeout(&state_bg, &turn.session_id, &turn.id).await;
                }
            }
            return;
        }
        for spec in resume {
            let state = state_bg.clone();
            tokio::spawn(async move {
                if let Err(err) = crate::api::continue_after_stack_restart(state, spec).await {
                    tracing::warn!("resume after restart failed: {err:#}");
                }
            });
        }
    });
}

async fn wait_sidecar(state: &AppState) -> bool {
    for _ in 0..40 {
        if state.sidecar.health().await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    false
}

pub async fn reconcile_loop(state: AppState) {
    let mut ticker = tokio::time::interval(Duration::from_secs(5));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        if let Err(err) = reconcile_once(&state).await {
            tracing::warn!("turn reconcile failed: {err:#}");
        }
    }
}

async fn reconcile_once(state: &AppState) -> anyhow::Result<()> {
    let timed = state.store.timeout_expired_turns()?;
    for turn in &timed {
        let _ = state.sidecar.cancel(&turn.session_id).await;
        publish_timeout(state, &turn.session_id, &turn.id).await;
    }
    if !timed.is_empty() {
        tracing::info!("reconciled {} expired turn(s)", timed.len());
    }

    let sidecar_up = state.sidecar.health().await;
    let busy = if sidecar_up {
        state.sidecar.busy_sessions().await.unwrap_or_default()
    } else {
        Vec::new()
    };
    let busy_ids: HashSet<String> = busy.iter().map(|b| b.session_id.clone()).collect();

    if sidecar_up {
        for turn in state.store.list_open_turns()? {
            if busy_ids.contains(&turn.session_id) {
                continue;
            }
            // Give the job a heartbeat window to call ensure_session / run_turn.
            let age = chrono::DateTime::parse_from_rfc3339(&turn.updated_at)
                .ok()
                .map(|t| chrono::Utc::now() - t.with_timezone(&chrono::Utc))
                .and_then(|d| d.to_std().ok())
                .unwrap_or(Duration::from_secs(0));
            if age < Duration::from_secs(20) {
                continue;
            }
            if state.store.finish_turn(
                &turn.session_id,
                &turn.id,
                "timed_out",
                Some("sidecar not running this turn"),
            )? {
                let _ = state
                    .store
                    .finalize_working_messages(&turn.session_id, "timed_out");
                publish_timeout(state, &turn.session_id, &turn.id).await;
            }
        }
    }

    let idle = state.store.list_idle_session_ids()?;
    let idle_set: HashSet<String> = idle.into_iter().collect();
    for row in busy {
        if idle_set.contains(&row.session_id) {
            tracing::info!(
                "cancelling orphan sidecar turn on idle session {}",
                row.session_id
            );
            let _ = state.sidecar.cancel(&row.session_id).await;
        }
    }

    let _ = state.store.reconcile_stale_turns();
    Ok(())
}

async fn publish_timeout(state: &AppState, session_id: &str, turn_id: &str) {
    let session = state.store.get_session(session_id).ok();
    state
        .publish(
            session_id,
            json!({
                "type": "timed_out",
                "turnId": turn_id,
                "busy": false,
                "working": false,
                "session": session,
            }),
        )
        .await;
}
