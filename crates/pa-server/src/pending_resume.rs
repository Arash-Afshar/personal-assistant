//! Snapshot of in-flight Cursor agents so a stack restart can resume them.
//!
//! `ensure-pa-server.sh --restart` writes `pending-resume.json` before systemd
//! kills the sidecar. Boot reads it (and any still-open SQLite turns), then
//! continues those chats instead of timing them out.

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

/// Prompt sent on the resumed turn. Agents must not restart the stack again
/// unless a unit is actually down — a second restart in ~90s is ignored.
pub const CONTINUE_PROMPT: &str = "\
[PA] The PA stack just restarted (ensure-pa-server / systemd). That restart \
finished successfully. Your previous in-flight command was interrupted by the \
restart itself.\n\n\
Continue from the last completed step. Do not restart the stack again unless \
`systemctl --user is-active pa-core-server.service pa-core-agent-sidecar.service` \
shows a unit is down. Finish remaining work (verify, commit if the user asked).";

/// Ignore a second auto-resume of the same session inside this window so a
/// continued turn cannot loop `ensure-pa-server.sh --restart`.
pub const AUTO_RESUME_DEBOUNCE_SECS: i64 = 90;

pub fn pending_path(state_dir: &Path) -> PathBuf {
    state_dir.join("pending-resume.json")
}

fn last_resume_path(state_dir: &Path) -> PathBuf {
    state_dir.join("last-auto-resume.json")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResumeSpec {
    pub session_id: String,
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PendingResume {
    #[serde(default)]
    pub written_at: String,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub agents: Vec<ResumeSpec>,
}

impl ResumeSpec {
    pub fn valid(&self) -> bool {
        !self.session_id.trim().is_empty() && !self.agent_id.trim().is_empty()
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn save(state_dir: &Path, pending: &PendingResume) -> Result<()> {
    fs::create_dir_all(state_dir)?;
    let path = pending_path(state_dir);
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(pending)?;
    fs::write(&tmp, body).with_context(|| format!("write {}", tmp.display()))?;
    fs::rename(&tmp, &path).with_context(|| format!("rename {}", path.display()))?;
    Ok(())
}

/// Read and delete the snapshot so a later boot cannot replay a stale list.
pub fn take(state_dir: &Path) -> Result<PendingResume> {
    let path = pending_path(state_dir);
    if !path.is_file() {
        return Ok(PendingResume::default());
    }
    let text = fs::read_to_string(&path).with_context(|| format!("read {}", path.display()))?;
    let _ = fs::remove_file(&path);
    if text.trim().is_empty() {
        return Ok(PendingResume::default());
    }
    let pending = serde_json::from_str::<PendingResume>(&text).unwrap_or_default();
    Ok(pending)
}

/// File wins on agent id when the session is already in `from_store`.
/// File-only rows with no matching open turn are dropped (that chat already settled).
pub fn merge_open_with_file(
    from_store: Vec<ResumeSpec>,
    from_file: PendingResume,
) -> Vec<ResumeSpec> {
    let mut by_session: HashMap<String, ResumeSpec> = HashMap::new();
    for spec in from_store {
        if spec.session_id.trim().is_empty() {
            continue;
        }
        by_session.insert(spec.session_id.clone(), spec);
    }
    for spec in from_file.agents {
        if !spec.valid() {
            continue;
        }
        match by_session.get_mut(&spec.session_id) {
            Some(existing) => {
                if existing.agent_id.trim().is_empty() {
                    existing.agent_id = spec.agent_id;
                }
                if existing.turn_id.is_none() {
                    existing.turn_id = spec.turn_id;
                }
            }
            None => {
                // No open turn — do not resurrect an idle session.
            }
        }
    }
    by_session.into_values().filter(|s| s.valid()).collect()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LastAutoResume {
    #[serde(default)]
    sessions: HashMap<String, String>,
}

pub fn should_auto_resume(state_dir: &Path, session_id: &str, now: DateTime<Utc>) -> bool {
    let path = last_resume_path(state_dir);
    let Ok(text) = fs::read_to_string(&path) else {
        return true;
    };
    let file: LastAutoResume = serde_json::from_str(&text).unwrap_or_default();
    let Some(prev) = file.sessions.get(session_id) else {
        return true;
    };
    let Ok(ts) = DateTime::parse_from_rfc3339(prev) else {
        return true;
    };
    let elapsed = now.signed_duration_since(ts.with_timezone(&Utc));
    elapsed.num_seconds() >= AUTO_RESUME_DEBOUNCE_SECS
}

pub fn mark_auto_resume(state_dir: &Path, session_id: &str, now: DateTime<Utc>) -> Result<()> {
    let path = last_resume_path(state_dir);
    let mut file = if path.is_file() {
        serde_json::from_str(&fs::read_to_string(&path).unwrap_or_default()).unwrap_or_default()
    } else {
        LastAutoResume::default()
    };
    file.sessions
        .insert(session_id.to_string(), now.to_rfc3339());
    if file.sessions.len() > 50 {
        let mut rows: Vec<(String, String)> = file.sessions.into_iter().collect();
        rows.sort_by(|a, b| a.1.cmp(&b.1));
        file.sessions = rows.into_iter().rev().take(50).collect();
    }
    fs::create_dir_all(state_dir)?;
    fs::write(path, serde_json::to_string_pretty(&file)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    fn tmp(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "pa-resume-{tag}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    fn spec(session: &str, agent: &str) -> ResumeSpec {
        ResumeSpec {
            session_id: session.into(),
            agent_id: agent.into(),
            turn_id: Some("turn-1".into()),
            cwd: Some("/tmp/pa-core".into()),
            provider: Some("cursor".into()),
            model: Some("auto".into()),
        }
    }

    #[test]
    fn take_is_one_shot() {
        let dir = tmp("take");
        save(
            &dir,
            &PendingResume {
                written_at: "now".into(),
                reason: "test".into(),
                agents: vec![spec("s1", "agent-1")],
            },
        )
        .unwrap();
        let first = take(&dir).unwrap();
        assert_eq!(first.agents.len(), 1);
        assert!(!pending_path(&dir).is_file());
        let second = take(&dir).unwrap();
        assert!(second.agents.is_empty());
    }

    #[test]
    fn merge_fills_agent_id_from_file_but_drops_file_only_sessions() {
        let store = vec![ResumeSpec {
            session_id: "open".into(),
            agent_id: String::new(),
            turn_id: Some("t".into()),
            cwd: None,
            provider: None,
            model: None,
        }];
        let file = PendingResume {
            agents: vec![
                spec("open", "agent-from-file"),
                spec("idle", "agent-stale"),
            ],
            ..PendingResume::default()
        };
        let merged = merge_open_with_file(store, file);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].session_id, "open");
        assert_eq!(merged[0].agent_id, "agent-from-file");
    }

    #[test]
    fn debounce_skips_second_resume_inside_window() {
        let dir = tmp("debounce");
        let t0 = Utc::now();
        assert!(should_auto_resume(&dir, "s1", t0));
        mark_auto_resume(&dir, "s1", t0).unwrap();
        assert!(!should_auto_resume(
            &dir,
            "s1",
            t0 + Duration::seconds(AUTO_RESUME_DEBOUNCE_SECS - 1)
        ));
        assert!(should_auto_resume(
            &dir,
            "s1",
            t0 + Duration::seconds(AUTO_RESUME_DEBOUNCE_SECS)
        ));
        assert!(should_auto_resume(&dir, "other", t0 + Duration::seconds(1)));
    }
}
