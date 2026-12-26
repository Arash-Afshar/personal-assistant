use anyhow::{anyhow, Context, Result};
use flate2::{write::GzEncoder, Compression};
use flate2::read::GzDecoder;
use rusqlite::{params, Connection, OptionalExtension};
use std::io::{Read as _, Write as _};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use uuid::Uuid;

pub struct Store {
    db: Mutex<Connection>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub cwd: String,
    pub area: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub created_at: String,
    pub provider: String,
    pub model: String,
    pub harness_agent_id: Option<String>,
    pub turn_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_turn_id: Option<String>,
    /// Last message timestamp, or created_at when the session is still empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Turn {
    pub id: String,
    pub session_id: String,
    pub state: String,
    pub provider_run_id: Option<String>,
    pub lease_expires_at: Option<String>,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone)]
pub struct OpenAgentTurn {
    pub session_id: String,
    pub turn_id: String,
    pub agent_id: String,
    pub cwd: String,
    pub provider: String,
    pub model: String,
}

/// Heartbeat is 15s; a missed pair of pings expires the lease.
pub const TURN_LEASE_SECS: i64 = 45;

const OPEN_TURN_SQL: &str = "state NOT IN ('terminal','failed','cancelled','timed_out')";

fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn lease_rfc3339() -> String {
    (chrono::Utc::now() + chrono::Duration::seconds(TURN_LEASE_SECS)).to_rfc3339()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    pub id: i64,
    pub session_id: String,
    pub ts: String,
    pub direction: String,
    pub body: String,
    pub kind: Option<String>,
    pub meta: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryProfile {
    pub text: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectCard {
    pub project_id: String,
    pub name: String,
    pub summary: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Digest {
    pub id: String,
    pub session_id: String,
    pub project_id: String,
    pub title: String,
    pub body: String,
    pub ts: String,
    pub harness_agent_id: Option<String>,
}

/// Audit payloads are stored gzip-compressed (see `turn_events` / `tool_calls`).
pub(crate) fn gzip_bytes(data: &[u8]) -> Result<Vec<u8>> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(data).context("gzip encode")?;
    enc.finish().context("gzip finish")
}

pub(crate) fn gunzip_bytes(data: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    GzDecoder::new(data).read_to_end(&mut out).context("gzip decode")?;
    Ok(out)
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let db = Connection::open(path).with_context(|| format!("open {}", path.display()))?;
        db.execute_batch(
            r#"
            PRAGMA journal_mode=WAL;
            -- WAL + NORMAL: durable enough (no corruption on crash; only the
            -- very last commits may be lost on power failure) and avoids an
            -- fsync per write, which made the per-event audit log stutter.
            PRAGMA synchronous=NORMAL;
            PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS projects (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              cwd TEXT NOT NULL,
              area TEXT,
              created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sessions (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL REFERENCES projects(id),
              title TEXT NOT NULL,
              created_at TEXT NOT NULL,
              provider TEXT NOT NULL,
              model TEXT NOT NULL,
              harness_agent_id TEXT,
              turn_state TEXT NOT NULL DEFAULT 'idle',
              current_turn_id TEXT
            );
            CREATE TABLE IF NOT EXISTS messages (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              session_id TEXT NOT NULL REFERENCES sessions(id),
              ts TEXT NOT NULL,
              direction TEXT NOT NULL,
              body TEXT NOT NULL,
              kind TEXT,
              meta TEXT
            );
            CREATE TABLE IF NOT EXISTS turns (
              id TEXT PRIMARY KEY,
              session_id TEXT NOT NULL,
              state TEXT NOT NULL,
              provider_run_id TEXT,
              lease_expires_at TEXT,
              error TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS memory_profile (
              id INTEGER PRIMARY KEY CHECK (id = 1),
              text TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS memory_project_cards (
              project_id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              summary TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS memory_digests (
              id TEXT PRIMARY KEY,
              session_id TEXT NOT NULL,
              project_id TEXT NOT NULL,
              title TEXT NOT NULL,
              body TEXT NOT NULL,
              ts TEXT NOT NULL,
              harness_agent_id TEXT
            );
            -- Audit log: append-only, gzip-compressed verbatim sidecar events.
            -- Independent of the display summary (messages.meta); truncating
            -- these tables never affects chat/history rendering.
            CREATE TABLE IF NOT EXISTS turn_events (
              seq INTEGER PRIMARY KEY AUTOINCREMENT,
              session_id TEXT NOT NULL,
              turn_id TEXT NOT NULL,
              ts TEXT NOT NULL,
              type TEXT NOT NULL,
              payload BLOB NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_turn_events_turn ON turn_events(turn_id, seq);
            CREATE INDEX IF NOT EXISTS idx_turn_events_session ON turn_events(session_id, seq);
            -- Structured tool-call record: full args + full output, gzipped.
            CREATE TABLE IF NOT EXISTS tool_calls (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              turn_id TEXT NOT NULL,
              session_id TEXT NOT NULL,
              tool_call_id TEXT NOT NULL,
              tool_name TEXT,
              args BLOB,
              status TEXT NOT NULL DEFAULT 'running',
              is_error INTEGER NOT NULL DEFAULT 0,
              output BLOB,
              started_at TEXT NOT NULL,
              completed_at TEXT,
              UNIQUE(turn_id, tool_call_id)
            );
            CREATE INDEX IF NOT EXISTS idx_tool_calls_turn ON tool_calls(turn_id);
            INSERT OR IGNORE INTO memory_profile(id, text, updated_at)
              VALUES (1, '', datetime('now'));
            "#,
        )?;
        Ok(Self {
            db: Mutex::new(db),
        })
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>> {
        self.db.lock().map_err(|_| anyhow!("store poisoned"))
    }

    pub fn list_projects(&self) -> Result<Vec<Project>> {
        let db = self.lock()?;
        // Inbox stays visible while it still has chats so in-progress (+) sessions
        // appear in the project catalog; empty inbox is hidden. Most-recent activity first.
        let mut stmt = db.prepare(
            "SELECT id, name, cwd, area, created_at FROM projects
             WHERE IFNULL(area, '') != 'inbox'
                OR EXISTS (SELECT 1 FROM sessions s WHERE s.project_id = projects.id)
             ORDER BY COALESCE(
               (SELECT MAX(m.ts) FROM messages m
                  INNER JOIN sessions s ON s.id = m.session_id
                  WHERE s.project_id = projects.id),
               (SELECT MAX(s.created_at) FROM sessions s WHERE s.project_id = projects.id),
               created_at
             ) DESC,
             name COLLATE NOCASE ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Project {
                id: r.get(0)?,
                name: r.get(1)?,
                cwd: r.get(2)?,
                area: r.get(3)?,
                created_at: r.get(4)?,
            })
        })?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    /// Canonical visible PA project — home for global (+) chats until auto-attach refiles.
    pub fn ensure_pa_project(&self, cwd: &str) -> Result<Project> {
        {
            let db = self.lock()?;
            let existing = db
                .query_row(
                    "SELECT id, name, cwd, area, created_at FROM projects
                     WHERE IFNULL(area, '') = 'pa' AND name = 'PA'
                     LIMIT 1",
                    [],
                    |r| {
                        Ok(Project {
                            id: r.get(0)?,
                            name: r.get(1)?,
                            cwd: r.get(2)?,
                            area: r.get(3)?,
                            created_at: r.get(4)?,
                        })
                    },
                )
                .optional()?;
            if let Some(mut project) = existing {
                if project.cwd != cwd {
                    db.execute(
                        "UPDATE projects SET cwd=?1 WHERE id=?2",
                        params![cwd, project.id],
                    )?;
                    project.cwd = cwd.to_string();
                }
                return Ok(project);
            }
        }
        self.create_project("PA", cwd, Some("pa"))
    }

    pub fn is_inbox_project(&self, project_id: &str) -> Result<bool> {
        let project = self.get_project(project_id)?;
        Ok(project.area.as_deref() == Some("inbox"))
    }

    pub fn is_default_pa_project(&self, project_id: &str) -> Result<bool> {
        let project = self.get_project(project_id)?;
        Ok(project.area.as_deref() == Some("pa") && project.name == "PA")
    }

    pub fn create_project(&self, name: &str, cwd: &str, area: Option<&str>) -> Result<Project> {
        let id = Uuid::new_v4().to_string().replace('-', "");
        let created_at = chrono::Utc::now().to_rfc3339();
        let project = Project {
            id: id.clone(),
            name: name.to_string(),
            cwd: cwd.to_string(),
            area: area.map(|s| s.to_string()),
            created_at: created_at.clone(),
        };
        self.lock()?.execute(
            "INSERT INTO projects(id, name, cwd, area, created_at) VALUES (?1,?2,?3,?4,?5)",
            params![project.id, project.name, project.cwd, project.area, project.created_at],
        )?;
        Ok(project)
    }

    pub fn get_project(&self, id: &str) -> Result<Project> {
        let db = self.lock()?;
        db.query_row(
            "SELECT id, name, cwd, area, created_at FROM projects WHERE id=?1",
            [id],
            |r| {
                Ok(Project {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    cwd: r.get(2)?,
                    area: r.get(3)?,
                    created_at: r.get(4)?,
                })
            },
        )
        .optional()?
        .ok_or_else(|| anyhow!("project not found"))
    }

    pub fn list_sessions(&self, project_id: &str) -> Result<Vec<Session>> {
        let db = self.lock()?;
        let mut stmt = db.prepare(
            "SELECT id, project_id, title, created_at, provider, model, harness_agent_id, turn_state,
                    current_turn_id,
                    COALESCE(
                      (SELECT MAX(ts) FROM messages WHERE session_id = sessions.id),
                      created_at
                    ) AS updated_at
             FROM sessions
             WHERE project_id=?1
             ORDER BY updated_at DESC, created_at DESC",
        )?;
        let rows = stmt.query_map([project_id], map_session_with_updated)?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn create_session(
        &self,
        project_id: &str,
        title: &str,
        provider: &str,
        model: &str,
    ) -> Result<Session> {
        let _ = self.get_project(project_id)?;
        let id = Uuid::new_v4().to_string().replace('-', "");
        let created_at = chrono::Utc::now().to_rfc3339();
        let session = Session {
            id: id.clone(),
            project_id: project_id.to_string(),
            title: title.to_string(),
            created_at: created_at.clone(),
            provider: provider.to_string(),
            model: model.to_string(),
            harness_agent_id: None,
            turn_state: "idle".into(),
            current_turn_id: None,
            updated_at: Some(created_at.clone()),
        };
        self.lock()?.execute(
            "INSERT INTO sessions(id, project_id, title, created_at, provider, model, turn_state)
             VALUES (?1,?2,?3,?4,?5,?6,'idle')",
            params![
                session.id,
                session.project_id,
                session.title,
                session.created_at,
                session.provider,
                session.model
            ],
        )?;
        Ok(session)
    }

    pub fn get_session(&self, id: &str) -> Result<Session> {
        let db = self.lock()?;
        db.query_row(
            "SELECT id, project_id, title, created_at, provider, model, harness_agent_id, turn_state,
                    current_turn_id
             FROM sessions WHERE id=?1",
            [id],
            map_session,
        )
        .optional()?
        .ok_or_else(|| anyhow!("session not found"))
    }

    pub fn set_session_agent(&self, session_id: &str, agent_id: &str) -> Result<()> {
        self.lock()?.execute(
            "UPDATE sessions SET harness_agent_id=?1 WHERE id=?2",
            params![agent_id, session_id],
        )?;
        Ok(())
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn set_turn_state(&self, session_id: &str, state: &str) -> Result<()> {
        self.lock()?.execute(
            "UPDATE sessions SET turn_state=?1 WHERE id=?2",
            params![state, session_id],
        )?;
        Ok(())
    }

    /// Atomic claim: only succeeds when the session is idle. Inserts the turn row
    /// with a lease in the same lock.
    pub fn claim_turn(&self, session_id: &str, turn_id: &str) -> Result<bool> {
        let now = now_rfc3339();
        let lease = lease_rfc3339();
        let db = self.lock()?;
        let n = db.execute(
            "UPDATE sessions SET turn_state='provider_running', current_turn_id=?1
             WHERE id=?2 AND turn_state='idle'",
            params![turn_id, session_id],
        )?;
        if n == 0 {
            return Ok(false);
        }
        db.execute(
            "INSERT INTO turns(id, session_id, state, lease_expires_at, created_at, updated_at)
             VALUES (?1,?2,'accepted',?3,?4,?5)",
            params![turn_id, session_id, lease, now, now],
        )?;
        Ok(true)
    }

    pub fn is_current_turn(&self, session_id: &str, turn_id: &str) -> Result<bool> {
        let session = self.get_session(session_id)?;
        Ok(session.turn_state != "idle" && session.current_turn_id.as_deref() == Some(turn_id))
    }

    pub fn get_turn(&self, turn_id: &str) -> Result<Option<Turn>> {
        let db = self.lock()?;
        db.query_row(
            "SELECT id, session_id, state, provider_run_id, lease_expires_at, error, created_at, updated_at
             FROM turns WHERE id=?1",
            [turn_id],
            map_turn,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn get_current_turn(&self, session_id: &str) -> Result<Option<Turn>> {
        let session = self.get_session(session_id)?;
        let Some(id) = session.current_turn_id else {
            return Ok(None);
        };
        self.get_turn(&id)
    }

    /// One-shot terminal: ignore if this turn is no longer current or already settled.
    pub fn finish_turn(
        &self,
        session_id: &str,
        turn_id: &str,
        state: &str,
        error: Option<&str>,
    ) -> Result<bool> {
        let now = now_rfc3339();
        let db = self.lock()?;
        let n = db.execute(
            &format!(
                "UPDATE turns SET state=?1, error=?2, updated_at=?3
                 WHERE id=?4 AND session_id=?5 AND {OPEN_TURN_SQL}"
            ),
            params![state, error, now, turn_id, session_id],
        )?;
        if n == 0 {
            return Ok(false);
        }
        db.execute(
            "UPDATE sessions SET turn_state='idle', current_turn_id=NULL
             WHERE id=?1 AND current_turn_id=?2",
            params![session_id, turn_id],
        )?;
        Ok(true)
    }

    pub fn mark_turn_running(&self, session_id: &str, turn_id: &str) -> Result<bool> {
        if !self.is_current_turn(session_id, turn_id)? {
            return Ok(false);
        }
        let now = now_rfc3339();
        let lease = lease_rfc3339();
        let n = self.lock()?.execute(
            &format!(
                "UPDATE turns SET state='provider_running', updated_at=?1, lease_expires_at=?2
                 WHERE id=?3 AND {OPEN_TURN_SQL}"
            ),
            params![now, lease, turn_id],
        )?;
        Ok(n > 0)
    }

    pub fn set_provider_run_id(&self, turn_id: &str, run_id: &str) -> Result<()> {
        self.lock()?.execute(
            "UPDATE turns SET provider_run_id=?1 WHERE id=?2",
            params![run_id, turn_id],
        )?;
        Ok(())
    }

    pub fn list_open_turns(&self) -> Result<Vec<Turn>> {
        let db = self.lock()?;
        let mut stmt = db.prepare(&format!(
            "SELECT id, session_id, state, provider_run_id, lease_expires_at, error, created_at, updated_at
             FROM turns WHERE {OPEN_TURN_SQL}"
        ))?;
        let rows = stmt.query_map([], map_turn)?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn list_running_session_ids(&self) -> Result<Vec<String>> {
        let db = self.lock()?;
        let mut stmt = db.prepare("SELECT id FROM sessions WHERE turn_state != 'idle'")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn list_idle_session_ids(&self) -> Result<Vec<String>> {
        let db = self.lock()?;
        let mut stmt = db.prepare("SELECT id FROM sessions WHERE turn_state = 'idle'")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    /// Time out every open turn whose lease has elapsed (or is missing).
    pub fn timeout_expired_turns(&self) -> Result<Vec<Turn>> {
        let now = now_rfc3339();
        let expired: Vec<Turn> = {
            let db = self.lock()?;
            let mut stmt = db.prepare(&format!(
                "SELECT id, session_id, state, provider_run_id, lease_expires_at, error, created_at, updated_at
                 FROM turns
                 WHERE {OPEN_TURN_SQL}
                   AND (lease_expires_at IS NULL OR lease_expires_at < ?1)"
            ))?;
            let rows = stmt.query_map([&now], map_turn)?;
            rows.filter_map(|r| r.ok()).collect()
        };
        let mut out = Vec::new();
        for turn in expired {
            if self.finish_turn(&turn.session_id, &turn.id, "timed_out", Some("lease expired"))? {
                let _ = self.finalize_working_messages(&turn.session_id, "timed_out");
                out.push(turn);
            }
        }
        Ok(out)
    }

    /// Force-timeout every open turn (server boot: sidecar handles are gone).
    pub fn timeout_all_open_turns(&self) -> Result<Vec<Turn>> {
        self.timeout_all_open_turns_except(&HashSet::new())
    }

    /// Same as [`timeout_all_open_turns`], but leave `keep` sessions running so
    /// boot can resume their harness agents.
    pub fn timeout_all_open_turns_except(&self, keep: &HashSet<String>) -> Result<Vec<Turn>> {
        let open = self.list_open_turns()?;
        let mut out = Vec::new();
        for turn in open {
            if keep.contains(&turn.session_id) {
                let _ = self.touch_turn(&turn.id);
                continue;
            }
            if self.finish_turn(&turn.session_id, &turn.id, "timed_out", Some("server restart"))? {
                let _ = self.finalize_working_messages(&turn.session_id, "timed_out");
                out.push(turn);
            }
        }
        // Orphan running sessions with no open turn row.
        let orphans = self.list_running_session_ids()?;
        for session_id in orphans {
            if keep.contains(&session_id) {
                continue;
            }
            let db = self.lock()?;
            db.execute(
                "UPDATE sessions SET turn_state='idle', current_turn_id=NULL WHERE id=?1",
                params![session_id],
            )?;
            drop(db);
            let _ = self.finalize_working_messages(&session_id, "timed_out");
        }
        self.heal_idle_working_messages()?;
        Ok(out)
    }

    /// Open turns that already have a harness agent id (resume candidates).
    pub fn list_open_agent_turns(&self) -> Result<Vec<OpenAgentTurn>> {
        let open = self.list_open_turns()?;
        let mut out = Vec::new();
        for turn in open {
            let Ok(session) = self.get_session(&turn.session_id) else {
                continue;
            };
            let Ok(project) = self.get_project(&session.project_id) else {
                continue;
            };
            out.push(OpenAgentTurn {
                session_id: session.id,
                turn_id: turn.id,
                agent_id: session
                    .harness_agent_id
                    .unwrap_or_default()
                    .trim()
                    .to_string(),
                cwd: project.cwd,
                provider: session.provider,
                model: session.model,
            });
        }
        Ok(out)
    }

    pub fn last_user_text(&self, session_id: &str) -> Result<Option<String>> {
        let msgs = self.list_messages(session_id, 0)?;
        Ok(msgs
            .into_iter()
            .rev()
            .find(|m| m.direction == "user")
            .map(|m| m.body))
    }

    pub fn working_agent_message(&self, session_id: &str) -> Result<Option<Message>> {
        let msgs = self.list_messages(session_id, 0)?;
        Ok(msgs.into_iter().rev().find(|m| {
            m.direction == "agent"
                && m.meta
                    .as_ref()
                    .and_then(|meta| meta.get("status"))
                    .and_then(|s| s.as_str())
                    == Some("working")
        }))
    }

    fn heal_idle_working_messages(&self) -> Result<usize> {
        let messages = {
            let db = self.lock()?;
            let mut stmt = db.prepare(
                "SELECT DISTINCT session_id FROM messages
                 WHERE direction='agent' AND meta LIKE '%\"status\":\"working\"%'",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            rows.filter_map(|r| r.ok()).collect::<Vec<_>>()
        };
        let mut n = 0usize;
        for sid in messages {
            if let Ok(session) = self.get_session(&sid) {
                if session.turn_state == "idle" {
                    let _ = self.finalize_working_messages(&sid, "cancelled");
                    n += 1;
                }
            }
        }
        Ok(n)
    }

    #[cfg(test)]
    pub fn expire_lease_for_test(&self, turn_id: &str) -> Result<()> {
        let past = (chrono::Utc::now() - chrono::Duration::seconds(5)).to_rfc3339();
        self.lock()?.execute(
            "UPDATE turns SET lease_expires_at=?1 WHERE id=?2",
            params![past, turn_id],
        )?;
        Ok(())
    }

    pub fn set_session_title(&self, session_id: &str, title: &str) -> Result<Session> {
        let label = title.trim();
        let label = if label.is_empty() { "New chat" } else { label };
        let label = &label.chars().take(80).collect::<String>();
        self.lock()?.execute(
            "UPDATE sessions SET title=?1 WHERE id=?2",
            params![label, session_id],
        )?;
        self.get_session(session_id)
    }

    pub fn set_session_project(&self, session_id: &str, project_id: &str) -> Result<Session> {
        let _ = self.get_project(project_id)?;
        let _ = self.get_session(session_id)?;
        self.lock()?.execute(
            "UPDATE sessions SET project_id=?1 WHERE id=?2",
            params![project_id, session_id],
        )?;
        self.get_session(session_id)
    }

    /// True when the session is still "New chat" and has exactly one user message.
    pub fn needs_title(&self, session_id: &str) -> Result<bool> {
        let session = self.get_session(session_id)?;
        if session.title != "New chat" {
            return Ok(false);
        }
        let count: i64 = self.lock()?.query_row(
            "SELECT COUNT(*) FROM messages WHERE session_id=?1 AND direction='user'",
            [session_id],
            |r| r.get(0),
        )?;
        Ok(count == 1)
    }

    /// True when the session can still be auto-filed onto a better-matching project.
    /// Inbox leftovers and global (+) chats parked on PA refile on the first user turn.
    pub fn needs_project(&self, session_id: &str) -> Result<bool> {
        let session = self.get_session(session_id)?;
        if self.is_inbox_project(&session.project_id)? {
            return Ok(true);
        }
        if !self.is_default_pa_project(&session.project_id)? {
            return Ok(false);
        }
        let count: i64 = self.lock()?.query_row(
            "SELECT COUNT(*) FROM messages WHERE session_id=?1 AND direction='user'",
            [session_id],
            |r| r.get(0),
        )?;
        Ok(count <= 1)
    }

    /// Compact catalog for matching a first message to a project (excludes inbox).
    pub fn project_match_memory(&self) -> Result<Vec<Value>> {
        let projects: Vec<Project> = self
            .list_projects()?
            .into_iter()
            .filter(|p| p.area.as_deref() != Some("inbox"))
            .collect();
        let cards = self.list_project_cards()?;
        let card_by_id: std::collections::HashMap<String, ProjectCard> = cards
            .into_iter()
            .map(|c| (c.project_id.clone(), c))
            .collect();
        let mut out = Vec::with_capacity(projects.len());
        for project in projects {
            let sessions = self.list_sessions(&project.id).unwrap_or_default();
            let recent: Vec<String> = sessions
                .into_iter()
                .filter(|s| s.title != "New chat")
                .take(5)
                .map(|s| s.title)
                .collect();
            let summary = card_by_id
                .get(&project.id)
                .map(|c| c.summary.clone())
                .unwrap_or_default();
            out.push(serde_json::json!({
                "id": project.id,
                "name": project.name,
                "area": project.area,
                "cwd": project.cwd,
                "summary": summary,
                "recentTitles": recent,
            }));
        }
        Ok(out)
    }

    pub fn get_message(&self, id: i64) -> Result<Message> {
        let db = self.lock()?;
        db.query_row(
            "SELECT id, session_id, ts, direction, body, kind, meta FROM messages WHERE id=?1",
            [id],
            map_message,
        )
        .optional()?
        .ok_or_else(|| anyhow!("message not found"))
    }

    pub fn add_message(
        &self,
        session_id: &str,
        direction: &str,
        body: &str,
        kind: Option<&str>,
        meta: Option<&Value>,
    ) -> Result<Message> {
        let ts = chrono::Utc::now().to_rfc3339();
        let meta_s = meta.map(|v| v.to_string());
        let db = self.lock()?;
        db.execute(
            "INSERT INTO messages(session_id, ts, direction, body, kind, meta)
             VALUES (?1,?2,?3,?4,?5,?6)",
            params![session_id, ts, direction, body, kind, meta_s],
        )?;
        let id = db.last_insert_rowid();
        Ok(Message {
            id,
            session_id: session_id.to_string(),
            ts,
            direction: direction.to_string(),
            body: body.to_string(),
            kind: kind.map(|s| s.to_string()),
            meta: meta.cloned(),
        })
    }

    pub fn update_message_body_meta(
        &self,
        id: i64,
        body: &str,
        meta: Option<&Value>,
    ) -> Result<()> {
        let meta_s = meta.map(|v| v.to_string());
        self.lock()?.execute(
            "UPDATE messages SET body=?1, meta=?2 WHERE id=?3",
            params![body, meta_s, id],
        )?;
        Ok(())
    }

    pub fn list_messages(&self, session_id: &str, after: i64) -> Result<Vec<Message>> {
        let db = self.lock()?;
        let mut stmt = db.prepare(
            "SELECT id, session_id, ts, direction, body, kind, meta FROM messages
             WHERE session_id=?1 AND id > ?2 ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![session_id, after], map_message)?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn get_profile(&self) -> Result<MemoryProfile> {
        let db = self.lock()?;
        db.query_row(
            "SELECT text, updated_at FROM memory_profile WHERE id=1",
            [],
            |r| {
                Ok(MemoryProfile {
                    text: r.get(0)?,
                    updated_at: r.get(1)?,
                })
            },
        )
        .map_err(Into::into)
    }

    pub fn set_profile(&self, text: &str) -> Result<MemoryProfile> {
        let updated_at = chrono::Utc::now().to_rfc3339();
        self.lock()?.execute(
            "UPDATE memory_profile SET text=?1, updated_at=?2 WHERE id=1",
            params![text, updated_at],
        )?;
        Ok(MemoryProfile {
            text: text.to_string(),
            updated_at,
        })
    }

    pub fn upsert_project_card(&self, project_id: &str, name: &str, summary: &str) -> Result<()> {
        let updated_at = chrono::Utc::now().to_rfc3339();
        self.lock()?.execute(
            "INSERT INTO memory_project_cards(project_id, name, summary, updated_at)
             VALUES (?1,?2,?3,?4)
             ON CONFLICT(project_id) DO UPDATE SET
               name=excluded.name, summary=excluded.summary, updated_at=excluded.updated_at",
            params![project_id, name, summary, updated_at],
        )?;
        Ok(())
    }

    pub fn list_project_cards(&self) -> Result<Vec<ProjectCard>> {
        let db = self.lock()?;
        let mut stmt = db.prepare(
            "SELECT project_id, name, summary, updated_at FROM memory_project_cards
             ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(ProjectCard {
                project_id: r.get(0)?,
                name: r.get(1)?,
                summary: r.get(2)?,
                updated_at: r.get(3)?,
            })
        })?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn add_digest(&self, digest: &Digest) -> Result<()> {
        self.lock()?.execute(
            "INSERT INTO memory_digests(id, session_id, project_id, title, body, ts, harness_agent_id)
             VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![
                digest.id,
                digest.session_id,
                digest.project_id,
                digest.title,
                digest.body,
                digest.ts,
                digest.harness_agent_id
            ],
        )?;
        Ok(())
    }

    pub fn list_digests(&self, limit: usize) -> Result<Vec<Digest>> {
        let db = self.lock()?;
        let mut stmt = db.prepare(
            "SELECT id, session_id, project_id, title, body, ts, harness_agent_id
             FROM memory_digests ORDER BY ts DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map([limit as i64], |r| {
            Ok(Digest {
                id: r.get(0)?,
                session_id: r.get(1)?,
                project_id: r.get(2)?,
                title: r.get(3)?,
                body: r.get(4)?,
                ts: r.get(5)?,
                harness_agent_id: r.get(6)?,
            })
        })?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn memory_pack_for_project(&self, project_id: &str) -> Result<Value> {
        let profile = self.get_profile()?;
        let card = {
            let db = self.lock()?;
            db.query_row(
                "SELECT name, summary FROM memory_project_cards WHERE project_id=?1",
                [project_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        };
        let digests: Vec<Value> = {
            let db = self.lock()?;
            let mut stmt = db.prepare(
                "SELECT id, title, body, ts, session_id FROM memory_digests
                 WHERE project_id=?1 ORDER BY ts DESC LIMIT 8",
            )?;
            let rows = stmt.query_map([project_id], |r| {
                Ok(serde_json::json!({
                    "id": r.get::<_, String>(0)?,
                    "title": r.get::<_, String>(1)?,
                    "body": r.get::<_, String>(2)?,
                    "ts": r.get::<_, String>(3)?,
                    "session_id": r.get::<_, String>(4)?,
                }))
            })?;
            rows.filter_map(|r| r.ok()).collect()
        };
        Ok(serde_json::json!({
            "profile": profile.text,
            "project": card.map(|(name, summary)| serde_json::json!({"name": name, "summary": summary})),
            "digests": digests,
        }))
    }

    /// Heartbeat so long-running turns are not mistaken for orphans.
    pub fn touch_turn(&self, turn_id: &str) -> Result<bool> {
        let now = now_rfc3339();
        let lease = lease_rfc3339();
        let n = self.lock()?.execute(
            &format!(
                "UPDATE turns SET updated_at=?1, lease_expires_at=?2
                 WHERE id=?3 AND {OPEN_TURN_SQL}"
            ),
            params![now, lease, turn_id],
        )?;
        Ok(n > 0)
    }

    /// Mark the current turn cancelled and idle the session. Returns the turn id if any.
    pub fn cancel_open_turns(&self, session_id: &str) -> Result<usize> {
        let session = self.get_session(session_id)?;
        let Some(turn_id) = session.current_turn_id.clone() else {
            let db = self.lock()?;
            db.execute(
                "UPDATE sessions SET turn_state='idle', current_turn_id=NULL WHERE id=?1",
                params![session_id],
            )?;
            return Ok(0);
        };
        if self.finish_turn(session_id, &turn_id, "cancelled", None)? {
            Ok(1)
        } else {
            Ok(0)
        }
    }

    /// Close agent rows still stuck in `status: working` (cancel / reconcile / heal).
    /// Returns the updated messages so callers can publish them.
    pub fn finalize_working_messages(
        &self,
        session_id: &str,
        status: &str,
    ) -> Result<Vec<Message>> {
        let messages = self.list_messages(session_id, 0)?;
        let mut out = Vec::new();
        for msg in messages {
            if msg.direction != "agent" {
                continue;
            }
            let Some(mut meta) = msg.meta.clone() else {
                continue;
            };
            let current = meta
                .get("status")
                .and_then(|s| s.as_str())
                .unwrap_or("");
            if current != "working" {
                continue;
            }
            if let Some(obj) = meta.as_object_mut() {
                obj.insert("status".to_string(), Value::String(status.to_string()));
            }
            let body = if msg.body.trim().is_empty() {
                match status {
                    "cancelled" => "Stopped.".to_string(),
                    "timed_out" => "Timed out.".to_string(),
                    _ => msg.body.clone(),
                }
            } else {
                msg.body.clone()
            };
            self.update_message_body_meta(msg.id, &body, Some(&meta))?;
            out.push(Message {
                id: msg.id,
                session_id: msg.session_id,
                ts: msg.ts,
                direction: msg.direction,
                body,
                kind: msg.kind,
                meta: Some(meta),
            });
        }
        Ok(out)
    }

    /// Expire leased turns and heal idle sessions that still show `working`.
    pub fn reconcile_stale_turns(&self) -> Result<usize> {
        let timed = self.timeout_expired_turns()?;
        // Sessions marked running with no open turn row (partial crash / bad cancel).
        let orphans: Vec<String> = {
            let db = self.lock()?;
            let mut stmt = db.prepare(&format!(
                "SELECT id FROM sessions
                 WHERE turn_state != 'idle'
                   AND id NOT IN (
                     SELECT session_id FROM turns WHERE {OPEN_TURN_SQL}
                   )"
            ))?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            rows.filter_map(|r| r.ok()).collect()
        };
        for session_id in &orphans {
            self.lock()?.execute(
                "UPDATE sessions SET turn_state='idle', current_turn_id=NULL WHERE id=?1",
                params![session_id],
            )?;
            let _ = self.finalize_working_messages(session_id, "timed_out");
        }
        let healed = self.heal_idle_working_messages()?;
        Ok(timed.len() + orphans.len() + healed)
    }

}

/// One verbatim sidecar event from the audit log (payload decompressed).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnEvent {
    pub seq: i64,
    pub session_id: String,
    pub turn_id: String,
    pub ts: String,
    pub r#type: String,
    pub payload: Value,
}

/// Structured tool-call audit record (args/output decompressed).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: i64,
    pub turn_id: String,
    pub session_id: String,
    pub tool_call_id: String,
    pub tool_name: Option<String>,
    pub args: Option<Value>,
    pub status: String,
    pub is_error: bool,
    pub output: Option<String>,
    pub started_at: String,
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditStats {
    pub audit_events: i64,
    pub tool_calls: i64,
    /// Sum of gzipped blob bytes across turn_events + tool_calls.
    pub audit_gzipped_bytes: i64,
}

impl Store {
    /// Append one verbatim sidecar event to the audit log (gzip-compressed).
    pub fn append_turn_event(&self, session_id: &str, turn_id: &str, r#type: &str, payload: &Value) -> Result<i64> {
        self.append_turn_events(session_id, turn_id, &[(r#type.to_string(), payload.clone())]).map(|v| v.into_iter().next().unwrap_or(0))
    }

    /// Append a batch of verbatim events in a single transaction (one commit).
    pub fn append_turn_events(&self, session_id: &str, turn_id: &str, events: &[(String, Value)]) -> Result<Vec<i64>> {
        let mut ids = Vec::with_capacity(events.len());
        let db = self.lock()?;
        let tx = db.unchecked_transaction()?;
        for (r#type, payload) in events {
            let packed = gzip_bytes(payload.to_string().as_bytes())?;
            tx.execute(
                "INSERT INTO turn_events(session_id, turn_id, ts, type, payload) VALUES (?1,?2,?3,?4,?5)",
                params![session_id, turn_id, now_rfc3339(), r#type, packed],
            )?;
            ids.push(tx.last_insert_rowid());
        }
        tx.commit()?;
        Ok(ids)
    }

    pub fn list_turn_events(&self, turn_id: &str, after_seq: i64, limit: i64) -> Result<Vec<TurnEvent>> {
        let db = self.lock()?;
        let mut stmt = db.prepare(
            "SELECT seq, session_id, turn_id, ts, type, payload FROM turn_events \
             WHERE turn_id=?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![turn_id, after_seq, limit], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, Vec<u8>>(5)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (seq, session_id, turn_id, ts, r#type, packed) = row?;
            let payload = gunzip_bytes(&packed).ok().and_then(|b| String::from_utf8(b).ok()).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
            out.push(TurnEvent { seq, session_id, turn_id, ts, r#type, payload });
        }
        Ok(out)
    }

    pub fn list_turn_ids_for_session(&self, session_id: &str) -> Result<Vec<String>> {
        let db = self.lock()?;
        let mut stmt = db.prepare("SELECT id FROM turns WHERE session_id=?1 ORDER BY created_at ASC")?;
        let rows = stmt.query_map(params![session_id], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows { out.push(row?); }
        Ok(out)
    }

    pub fn list_turn_events_for_session(&self, session_id: &str, after_seq: i64, limit: i64) -> Result<Vec<TurnEvent>> {
        let db = self.lock()?;
        let mut stmt = db.prepare("SELECT seq, session_id, turn_id, ts, type, payload FROM turn_events WHERE session_id=?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3")?;
        let rows = stmt.query_map(params![session_id, after_seq, limit], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, Vec<u8>>(5)?)))?;
        let mut out = Vec::new();
        for row in rows {
            let (seq, session_id, turn_id, ts, r#type, packed) = row?;
            let payload = gunzip_bytes(&packed).ok().and_then(|b| String::from_utf8(b).ok()).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
            out.push(TurnEvent { seq, session_id, turn_id, ts, r#type, payload });
        }
        Ok(out)
    }

    pub fn list_tool_calls_for_session(&self, session_id: &str) -> Result<Vec<ToolCall>> {
        let mut out = Vec::new();
        for turn_id in self.list_turn_ids_for_session(session_id)? {
            out.extend(self.list_tool_calls(&turn_id)?);
        }
        Ok(out)
    }

    pub fn tool_call_started(&self, turn_id: &str, session_id: &str, tool_call_id: &str, tool_name: Option<&str>, args: Option<&Value>) -> Result<()> {
        let packed = match args {
            Some(a) => Some(gzip_bytes(a.to_string().as_bytes())?),
            None => None,
        };
        let db = self.lock()?;
        db.execute(
            "INSERT INTO tool_calls(turn_id, session_id, tool_call_id, tool_name, args, status, is_error, started_at) \
             VALUES (?1,?2,?3,?4,?5,'running',0,?6) \
             ON CONFLICT(turn_id, tool_call_id) DO UPDATE SET \
               tool_name = COALESCE(excluded.tool_name, tool_calls.tool_name), \
               args = COALESCE(excluded.args, tool_calls.args)",
            params![turn_id, session_id, tool_call_id, tool_name, packed, now_rfc3339()],
        )?;
        Ok(())
    }

    /// Mark a tool call finished; `output` (full, untruncated) and `args`
    /// are stored gzipped when provided.
    pub fn tool_call_completed(&self, turn_id: &str, tool_call_id: &str, tool_name: Option<&str>, args: Option<&Value>, is_error: bool, output: Option<&str>) -> Result<()> {
        let packed_args = match args { Some(a) => Some(gzip_bytes(a.to_string().as_bytes())?), None => None };
        let packed_output = match output { Some(o) => Some(gzip_bytes(o.as_bytes())?), None => None };
        let db = self.lock()?;
        db.execute(
            "INSERT INTO tool_calls(turn_id, session_id, tool_call_id, tool_name, args, status, is_error, output, started_at, completed_at) \
             VALUES (?1,'',?2,?3,?4,'completed',?5,?6,?7,?7) \
             ON CONFLICT(turn_id, tool_call_id) DO UPDATE SET \
               tool_name = COALESCE(excluded.tool_name, tool_calls.tool_name), \
               args = COALESCE(excluded.args, tool_calls.args), \
               status = 'completed', is_error = ?5, output = COALESCE(excluded.output, tool_calls.output), completed_at = ?7",
            params![turn_id, tool_call_id, tool_name, packed_args, is_error as i64, packed_output, now_rfc3339()],
        )?;
        Ok(())
    }

    pub fn list_tool_calls(&self, turn_id: &str) -> Result<Vec<ToolCall>> {
        let db = self.lock()?;
        let mut stmt = db.prepare(
            "SELECT id, turn_id, session_id, tool_call_id, tool_name, args, status, is_error, output, started_at, completed_at \
             FROM tool_calls WHERE turn_id=?1 ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![turn_id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, Option<Vec<u8>>>(5)?, r.get::<_, String>(6)?, r.get::<_, i64>(7)?, r.get::<_, Option<Vec<u8>>>(8)?, r.get::<_, String>(9)?, r.get::<_, Option<String>>(10)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (id, turn_id, session_id, tool_call_id, tool_name, args, status, is_error, output, started_at, completed_at) = row?;
            let args = args.and_then(|b| gunzip_bytes(&b).ok()).and_then(|b| String::from_utf8(b).ok()).and_then(|s| serde_json::from_str(&s).ok());
            let output = output.and_then(|b| gunzip_bytes(&b).ok()).and_then(|b| String::from_utf8(b).ok());
            out.push(ToolCall { id, turn_id, session_id, tool_call_id, tool_name, args, status, is_error: is_error != 0, output, started_at, completed_at });
        }
        Ok(out)
    }

    pub fn audit_stats(&self) -> Result<AuditStats> {
        let db = self.lock()?;
        let audit_events: i64 = db.query_row("SELECT COUNT(*) FROM turn_events", [], |r| r.get(0))?;
        let tool_calls: i64 = db.query_row("SELECT COUNT(*) FROM tool_calls", [], |r| r.get(0))?;
        let audit_gzipped_bytes: i64 = db.query_row(
            "SELECT (SELECT COALESCE(SUM(LENGTH(payload)),0) FROM turn_events) \
             + (SELECT COALESCE(SUM(LENGTH(args)),0) FROM tool_calls) \
             + (SELECT COALESCE(SUM(LENGTH(output)),0) FROM tool_calls)",
            [], |r| r.get(0),
        )?;
        Ok(AuditStats { audit_events, tool_calls, audit_gzipped_bytes })
    }

    /// Delete all audit data. Display history (messages) is untouched.
    pub fn truncate_audit(&self) -> Result<(usize, usize)> {
        let db = self.lock()?;
        let events = db.execute("DELETE FROM turn_events", [])?;
        let calls = db.execute("DELETE FROM tool_calls", [])?;
        Ok((events, calls))
    }
}

fn map_session(r: &rusqlite::Row<'_>) -> rusqlite::Result<Session> {
    Ok(Session {
        id: r.get(0)?,
        project_id: r.get(1)?,
        title: r.get(2)?,
        created_at: r.get(3)?,
        provider: r.get(4)?,
        model: r.get(5)?,
        harness_agent_id: r.get(6)?,
        turn_state: r.get(7)?,
        current_turn_id: r.get(8)?,
        updated_at: None,
    })
}

fn map_session_with_updated(r: &rusqlite::Row<'_>) -> rusqlite::Result<Session> {
    let mut session = map_session(r)?;
    let updated: String = r.get(9)?;
    session.updated_at = Some(updated);
    Ok(session)
}

fn map_turn(r: &rusqlite::Row<'_>) -> rusqlite::Result<Turn> {
    Ok(Turn {
        id: r.get(0)?,
        session_id: r.get(1)?,
        state: r.get(2)?,
        provider_run_id: r.get(3)?,
        lease_expires_at: r.get(4)?,
        error: r.get(5)?,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
    })
}

/// Short chat title from the first user message (fallback before/without LLM).
pub fn title_from_message(body: &str) -> String {
    let mut text = body.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return "New chat".into();
    }
    for sep in ['.', '!', '?'] {
        if let Some(cut) = text.find(sep) {
            if cut > 0 && cut <= 60 {
                text = text[..cut].to_string();
                break;
            }
        }
    }
    if text.chars().count() > 48 {
        let clipped: String = text.chars().take(48).collect();
        text = if let Some(idx) = clipped.rfind(' ') {
            clipped[..idx].to_string()
        } else {
            clipped
        };
    }
    let out: String = text.chars().take(80).collect();
    if out.is_empty() {
        "New chat".into()
    } else {
        out
    }
}

fn map_message(r: &rusqlite::Row<'_>) -> rusqlite::Result<Message> {
    let meta_s: Option<String> = r.get(6)?;
    let meta = meta_s.and_then(|s| serde_json::from_str(&s).ok());
    Ok(Message {
        id: r.get(0)?,
        session_id: r.get(1)?,
        ts: r.get(2)?,
        direction: r.get(3)?,
        body: r.get(4)?,
        kind: r.get(5)?,
        meta,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    fn temp_store(tag: &str) -> Store {
        let path = std::env::temp_dir().join(format!(
            "pa-store-{tag}-{}.sqlite",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        Store::open(&path).expect("open store")
    }

    #[test]
    fn audit_events_roundtrip_gzipped_and_ordered() {
        let store = temp_store("audit-events");
        let big = "x".repeat(20_000);
        store.append_turn_event("s1", "t1", "message", &json!({ "type": "message", "text": big })).unwrap();
        store.append_turn_event("s1", "t1", "done", &json!({ "type": "done" })).unwrap();
        let events = store.list_turn_events("t1", 0, 10).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].r#type, "message");
        assert_eq!(events[0].payload.get("text").unwrap().as_str().unwrap().len(), 20_000);
        assert!(events[0].seq < events[1].seq);
        let stats = store.audit_stats().unwrap();
        assert_eq!(stats.audit_events, 2);
        assert!(stats.audit_gzipped_bytes > 0 && stats.audit_gzipped_bytes < 20_000, "gzipped payload should shrink");
    }

    #[test]
    fn tool_calls_store_full_args_and_output() {
        let store = temp_store("audit-tools");
        store.tool_call_started("t1", "s1", "tc-1", Some("bash"), Some(&json!({ "command": "ls -la", "timeout": 30 }))).unwrap();
        store.tool_call_completed("t1", "tc-1", Some("bash"), None, false, Some(&"line\n".repeat(5_000))).unwrap();
        let calls = store.list_tool_calls("t1").unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].tool_name.as_deref(), Some("bash"));
        let args = calls[0].args.clone().unwrap();
        assert_eq!(args.get("command").unwrap(), "ls -la");
        assert_eq!(calls[0].output.clone().unwrap().len(), 25_000);
        assert_eq!(calls[0].status, "completed");
        let (events, calls_deleted) = store.truncate_audit().unwrap();
        assert_eq!((events, calls_deleted), (0, 1));
        assert!(store.list_tool_calls("t1").unwrap().is_empty());
    }

    #[test]
    fn list_projects_orders_by_recent_session_activity() {
        let store = temp_store("proj-order");
        let older = store
            .create_project("Alpha", "/tmp/a", Some("pa"))
            .unwrap();
        let newer = store
            .create_project("Beta", "/tmp/b", Some("pa"))
            .unwrap();
        let _ = store
            .create_session(&older.id, "Old chat", "cursor", "auto")
            .unwrap();
        std::thread::sleep(Duration::from_millis(5));
        let _ = store
            .create_session(&newer.id, "New chat", "cursor", "auto")
            .unwrap();

        let listed = store.list_projects().unwrap();
        assert_eq!(listed[0].id, newer.id);
        assert_eq!(listed[1].id, older.id);
    }

    #[test]
    fn list_sessions_orders_by_last_message() {
        let store = temp_store("sess-order");
        let project = store
            .create_project("PA", "/tmp/pa-core", Some("pa"))
            .unwrap();
        let first = store
            .create_session(&project.id, "First", "cursor", "auto")
            .unwrap();
        std::thread::sleep(Duration::from_millis(5));
        let second = store
            .create_session(&project.id, "Second", "cursor", "auto")
            .unwrap();
        store
            .add_message(&first.id, "user", "bump first", None, None)
            .unwrap();

        let listed = store.list_sessions(&project.id).unwrap();
        assert_eq!(listed[0].id, first.id, "session with newer message floats up");
        assert_eq!(listed[1].id, second.id);
        assert!(listed[0].updated_at.is_some());
    }

    #[test]
    fn inbox_with_sessions_is_listed_empty_inbox_hidden() {
        let store = temp_store("inbox-vis");
        let inbox = store
            .create_project("Inbox", "/tmp/pa-core", Some("inbox"))
            .unwrap();
        let _ = store.create_project("Other", "/tmp/other", None).unwrap();
        assert!(
            !store
                .list_projects()
                .unwrap()
                .iter()
                .any(|p| p.id == inbox.id),
            "empty inbox hidden"
        );
        let _ = store
            .create_session(&inbox.id, "Parked", "cursor", "auto")
            .unwrap();
        assert!(
            store
                .list_projects()
                .unwrap()
                .iter()
                .any(|p| p.id == inbox.id),
            "inbox with chats visible"
        );
    }

    #[test]
    fn ensure_pa_project_and_needs_project_for_first_turn() {
        let store = temp_store("pa-park");
        let pa = store.ensure_pa_project("/tmp/pa-core").unwrap();
        assert_eq!(pa.name, "PA");
        assert_eq!(pa.area.as_deref(), Some("pa"));
        let session = store
            .create_session(&pa.id, "New chat", "cursor", "auto")
            .unwrap();
        assert!(store.needs_project(&session.id).unwrap());
        store
            .add_message(&session.id, "user", "hello", None, None)
            .unwrap();
        assert!(store.needs_project(&session.id).unwrap());
        store
            .add_message(&session.id, "user", "again", None, None)
            .unwrap();
        assert!(!store.needs_project(&session.id).unwrap());
    }

    fn seed_session(store: &Store) -> Session {
        let project = store
            .create_project("PA", "/tmp/pa-core", Some("pa"))
            .unwrap();
        store
            .create_session(&project.id, "Chat", "cursor", "auto")
            .unwrap()
    }

    #[test]
    fn list_messages_is_after_only_and_ascending() {
        let store = temp_store("messages-after");
        let session = seed_session(&store);
        let m1 = store.add_message(&session.id, "user", "one", None, None).unwrap();
        let m2 = store.add_message(&session.id, "agent", "two", None, None).unwrap();
        let m3 = store.add_message(&session.id, "user", "three", None, None).unwrap();
        let all = store.list_messages(&session.id, 0).unwrap();
        assert_eq!(all.iter().map(|m| m.id).collect::<Vec<_>>(), vec![m1.id, m2.id, m3.id]);
        let tail = store.list_messages(&session.id, m2.id).unwrap();
        assert_eq!(tail.iter().map(|m| m.id).collect::<Vec<_>>(), vec![m3.id]);
        assert!(store.list_messages(&session.id, m3.id).unwrap().is_empty());
    }

    #[test]
    fn list_turn_events_for_session_orders_by_seq_and_limits() {
        let store = temp_store("session-events");
        store.append_turn_event("s1", "t1", "message", &json!({ "n": 1 })).unwrap();
        store.append_turn_event("s1", "t1", "tool", &json!({ "n": 2 })).unwrap();
        store.append_turn_event("s2", "t2", "message", &json!({ "n": 3 })).unwrap();
        store.append_turn_event("s1", "t1", "done", &json!({ "n": 4 })).unwrap();
        let events = store.list_turn_events_for_session("s1", 0, 10).unwrap();
        assert_eq!(events.len(), 3);
        assert_eq!(events.iter().map(|e| e.r#type.as_str()).collect::<Vec<_>>(), vec!["message", "tool", "done"]);
        let after = store.list_turn_events_for_session("s1", events[1].seq, 10).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].r#type, "done");
        assert!(store.list_turn_events_for_session("s1", 0, 2).unwrap().len() == 2);
    }

    #[test]
    fn claim_turn_cas_rejects_second_sender() {
        let store = temp_store("cas");
        let session = seed_session(&store);
        assert!(store.claim_turn(&session.id, "turn-a").unwrap());
        assert!(!store.claim_turn(&session.id, "turn-b").unwrap());
        let session = store.get_session(&session.id).unwrap();
        assert_eq!(session.turn_state, "provider_running");
        assert_eq!(session.current_turn_id.as_deref(), Some("turn-a"));
        assert!(store.get_turn("turn-b").unwrap().is_none());
    }

    #[test]
    fn late_done_after_cancel_and_new_send_does_not_idle_new_turn() {
        let store = temp_store("fence");
        let session = seed_session(&store);
        assert!(store.claim_turn(&session.id, "turn-a").unwrap());
        store.cancel_open_turns(&session.id).unwrap();
        let session = store.get_session(&session.id).unwrap();
        assert_eq!(session.turn_state, "idle");
        assert!(session.current_turn_id.is_none());

        assert!(store.claim_turn(&session.id, "turn-b").unwrap());
        assert!(!store
            .finish_turn(&session.id, "turn-a", "terminal", None)
            .unwrap());
        let session = store.get_session(&session.id).unwrap();
        assert_eq!(session.turn_state, "provider_running");
        assert_eq!(session.current_turn_id.as_deref(), Some("turn-b"));
        assert!(store.is_current_turn(&session.id, "turn-b").unwrap());
        assert!(!store.is_current_turn(&session.id, "turn-a").unwrap());
    }

    #[test]
    fn lease_expiry_times_out_open_turn() {
        let store = temp_store("lease");
        let session = seed_session(&store);
        assert!(store.claim_turn(&session.id, "turn-a").unwrap());
        store
            .add_message(
                &session.id,
                "agent",
                "",
                Some("reply"),
                Some(&serde_json::json!({"status": "working"})),
            )
            .unwrap();
        store.expire_lease_for_test("turn-a").unwrap();
        let timed = store.timeout_expired_turns().unwrap();
        assert_eq!(timed.len(), 1);
        let session = store.get_session(&session.id).unwrap();
        assert_eq!(session.turn_state, "idle");
        assert!(session.current_turn_id.is_none());
        let msgs = store.list_messages(&session.id, 0).unwrap();
        assert_eq!(
            msgs[0]
                .meta
                .as_ref()
                .and_then(|m| m.get("status"))
                .and_then(|s| s.as_str()),
            Some("timed_out")
        );
    }

    #[test]
    fn orphan_running_session_without_turn_row_is_cleared() {
        let store = temp_store("orphan");
        let session = seed_session(&store);
        store.set_turn_state(&session.id, "provider_running").unwrap();
        let n = store.reconcile_stale_turns().unwrap();
        assert!(n >= 1);
        let session = store.get_session(&session.id).unwrap();
        assert_eq!(session.turn_state, "idle");
    }

    #[test]
    fn timeout_all_open_turns_keeps_resume_sessions() {
        let store = temp_store("keep-resume");
        let keep = seed_session(&store);
        let drop_s = seed_session(&store);
        store.set_session_agent(&keep.id, "agent-keep").unwrap();
        store.set_session_agent(&drop_s.id, "agent-drop").unwrap();
        assert!(store.claim_turn(&keep.id, "turn-keep").unwrap());
        assert!(store.claim_turn(&drop_s.id, "turn-drop").unwrap());
        let mut skip = HashSet::new();
        skip.insert(keep.id.clone());
        let timed = store.timeout_all_open_turns_except(&skip).unwrap();
        assert_eq!(timed.len(), 1);
        assert_eq!(timed[0].id, "turn-drop");
        assert!(store.is_current_turn(&keep.id, "turn-keep").unwrap());
        let drop_s = store.get_session(&drop_s.id).unwrap();
        assert_eq!(drop_s.turn_state, "idle");
        let open = store.list_open_agent_turns().unwrap();
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].session_id, keep.id);
        assert_eq!(open[0].agent_id, "agent-keep");
    }

    #[test]
    fn finish_turn_is_one_shot() {
        let store = temp_store("oneshot");
        let session = seed_session(&store);
        assert!(store.claim_turn(&session.id, "turn-a").unwrap());
        assert!(store
            .finish_turn(&session.id, "turn-a", "terminal", None)
            .unwrap());
        assert!(!store
            .finish_turn(&session.id, "turn-a", "failed", Some("nope"))
            .unwrap());
        let turn = store.get_turn("turn-a").unwrap().unwrap();
        assert_eq!(turn.state, "terminal");
    }
}
