//! Storage visibility: how much of `pa.sqlite` is the chat/memory summary
//! versus the (separate, truncatable) audit log. Read-only — this never
//! writes to the database and never affects how PA works.

use crate::state::pa_state_root;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use std::path::PathBuf;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageStats {
    pub db_path: PathBuf,
    pub db_bytes: u64,
    /// Everything except the audit blobs (file size minus gzipped audit
    /// bytes; includes page overhead, so approximate).
    pub summary_bytes: u64,
    pub audit_bytes: i64,
    pub audit_events: i64,
    pub tool_calls: i64,
}

fn db_path() -> PathBuf {
    pa_state_root().join("pa.sqlite")
}

#[tauri::command]
pub fn storage_stats() -> Result<StorageStats, String> {
    let path = db_path();
    let db_bytes = std::fs::metadata(&path)
        .map(|m| m.len())
        .map_err(|e| format!("database not found at {}: {e}", path.display()))?;
    let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("open database read-only: {e}"))?;
    // Audit tables may not exist on a pre-audit DB; treat as empty.
    let audit_events: i64 = conn
        .query_row("SELECT COUNT(*) FROM turn_events", [], |r| r.get(0))
        .unwrap_or(0);
    let tool_calls: i64 = conn
        .query_row("SELECT COUNT(*) FROM tool_calls", [], |r| r.get(0))
        .unwrap_or(0);
    let audit_bytes: i64 = conn
        .query_row(
            "SELECT (SELECT COALESCE(SUM(LENGTH(payload)),0) FROM turn_events) \
             + (SELECT COALESCE(SUM(LENGTH(args)),0) FROM tool_calls) \
             + (SELECT COALESCE(SUM(LENGTH(output)),0) FROM tool_calls)",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    Ok(StorageStats {
        summary_bytes: db_bytes.saturating_sub(audit_bytes.max(0) as u64),
        db_path: path,
        db_bytes,
        audit_bytes,
        audit_events,
        tool_calls,
    })
}
