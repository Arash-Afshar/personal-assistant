//! Agent → phone file delivery.
//!
//! Agents write downloadable files under `{cwd}/.pa-out/` **only when the user
//! explicitly asks** for a saveable file. On turn completion, core copies
//! new/changed files into `state_dir/downloads/{sessionId}/`, removes the
//! harvested sources from `.pa-out/` (so they are not re-chipped later), and
//! attaches them to the agent message as `meta.files` for the web UI.

use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use uuid::Uuid;

const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_FILES_PER_TURN: usize = 32;

pub fn safe_file_name(raw: &str) -> String {
    let leaf = Path::new(raw)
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

pub fn mime_for_name(name: &str) -> String {
    mime_guess::from_path(name)
        .first_or_octet_stream()
        .essence_str()
        .to_string()
}

pub fn downloads_dir(state_dir: &Path, session_id: &str) -> PathBuf {
    state_dir.join("downloads").join(session_id)
}

pub fn pa_out_dir(cwd: &str) -> PathBuf {
    Path::new(cwd).join(".pa-out")
}

/// Copy `.pa-out/` files modified at/after `since` into the session downloads store.
pub async fn harvest_pa_out(
    state_dir: &Path,
    session_id: &str,
    cwd: &str,
    since: SystemTime,
) -> Result<Vec<Value>> {
    let out_dir = pa_out_dir(cwd);
    if !out_dir.is_dir() {
        return Ok(vec![]);
    }

    let out_canon = tokio::fs::canonicalize(&out_dir)
        .await
        .with_context(|| format!("canonicalize {}", out_dir.display()))?;

    let mut entries = tokio::fs::read_dir(&out_dir)
        .await
        .with_context(|| format!("read {}", out_dir.display()))?;

    let dest_root = downloads_dir(state_dir, session_id);
    tokio::fs::create_dir_all(&dest_root)
        .await
        .with_context(|| format!("create {}", dest_root.display()))?;

    let mut files = Vec::new();
    while let Some(entry) = entries.next_entry().await? {
        if files.len() >= MAX_FILES_PER_TURN {
            break;
        }
        let path = entry.path();
        let meta = match entry.metadata().await {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !meta.is_file() {
            continue;
        }
        if meta.len() == 0 || meta.len() > MAX_FILE_BYTES {
            continue;
        }
        let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        if modified < since {
            continue;
        }

        // Reject path escape (symlinks outside .pa-out).
        let Ok(canon) = tokio::fs::canonicalize(&path).await else {
            continue;
        };
        if !canon.starts_with(&out_canon) {
            continue;
        }

        let raw_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("file.bin");
        let name = safe_file_name(raw_name);
        let id = Uuid::new_v4().to_string();
        let stored = format!("{id}-{name}");
        let dest = dest_root.join(&stored);
        tokio::fs::copy(&path, &dest)
            .await
            .with_context(|| format!("copy {} → {}", path.display(), dest.display()))?;
        // Drop the source so a later turn cannot re-harvest the same file
        // (mtime bumps, clock skew, leftover agent notes, etc.).
        if let Err(err) = tokio::fs::remove_file(&path).await {
            tracing::warn!(
                "failed to remove harvested .pa-out file {}: {err:#}",
                path.display()
            );
        }

        let mime = mime_for_name(&name);
        let bytes = meta.len();
        files.push(json!({
            "id": id,
            "name": name,
            "mime": mime,
            "bytes": bytes,
            "url": format!("/api/sessions/{session_id}/files/{id}"),
        }));
    }

    files.sort_by(|a, b| {
        let an = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let bn = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
        an.cmp(bn)
    });
    Ok(files)
}

/// Resolve a stored download by file id within a session's downloads dir.
pub async fn resolve_download(
    state_dir: &Path,
    session_id: &str,
    file_id: &str,
) -> Result<(PathBuf, String)> {
    let id = file_id.trim();
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == '-')
    {
        return Err(anyhow!("invalid file id"));
    }

    let root = downloads_dir(state_dir, session_id);
    if !root.is_dir() {
        return Err(anyhow!("file not found"));
    }
    let root_canon = tokio::fs::canonicalize(&root).await?;

    let mut entries = tokio::fs::read_dir(&root).await?;
    let prefix = format!("{id}-");
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with(&prefix) {
            continue;
        }
        let path = entry.path();
        let meta = entry.metadata().await?;
        if !meta.is_file() {
            continue;
        }
        let canon = tokio::fs::canonicalize(&path).await?;
        if !canon.starts_with(&root_canon) {
            continue;
        }
        let display_name = name[prefix.len()..].to_string();
        let display_name = if display_name.is_empty() {
            "download.bin".into()
        } else {
            display_name
        };
        return Ok((canon, display_name));
    }
    Err(anyhow!("file not found"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    #[tokio::test]
    async fn harvests_new_pa_out_files() {
        let tmp = std::env::temp_dir().join(format!(
            "pa-deliverables-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        ));
        let cwd = tmp.join("proj");
        let state = tmp.join("state");
        let out = cwd.join(".pa-out");
        std::fs::create_dir_all(&out).unwrap();

        // File older than `since` must be skipped.
        std::fs::write(out.join("old.txt"), b"old").unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        let since = SystemTime::now();
        tokio::time::sleep(Duration::from_millis(20)).await;
        std::fs::write(out.join("plan.md"), b"# hello\n").unwrap();

        let files = harvest_pa_out(&state, "sess1", cwd.to_str().unwrap(), since)
            .await
            .unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["name"], "plan.md");
        assert_eq!(files[0]["mime"], "text/markdown");
        let id = files[0]["id"].as_str().unwrap();
        let (path, name) = resolve_download(&state, "sess1", id).await.unwrap();
        assert_eq!(name, "plan.md");
        assert_eq!(std::fs::read_to_string(path).unwrap(), "# hello\n");
        // Harvested source is removed; older unharvested file remains.
        assert!(!out.join("plan.md").exists());
        assert!(out.join("old.txt").exists());

        // Second harvest must not re-chip the already-delivered file.
        let again = harvest_pa_out(&state, "sess1", cwd.to_str().unwrap(), since)
            .await
            .unwrap();
        assert!(again.is_empty());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn safe_name_strips_path() {
        assert_eq!(safe_file_name("../../evil.md"), "evil.md");
        assert_eq!(safe_file_name(""), "file.bin");
    }
}
