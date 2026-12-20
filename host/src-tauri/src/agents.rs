//! Detect installed AI agent CLIs / apps (legacy `list_agents` CLI command).

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    pub label: String,
    pub detected: bool,
    pub path: Option<String>,
    pub download_url: String,
    pub download_label: String,
}

fn which(bin: &str) -> Option<PathBuf> {
    let output = Command::new("which").arg(bin).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(PathBuf::from(s))
    }
}

/// GUI apps on macOS (and some Linux desktops) get a minimal PATH that often
/// omits Homebrew /usr/local and app-bundled bins. Probe those directly.
fn known_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local/bin"));
        dirs.push(home.join(".cargo/bin"));
        #[cfg(target_os = "macos")]
        {
            dirs.push(home.join("Applications/Cursor.app/Contents/Resources/app/bin"));
            dirs.push(home.join("Applications/Grok Build.app/Contents/Resources/app/bin"));
        }
    }
    dirs.extend([
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/bin"),
    ]);
    #[cfg(target_os = "macos")]
    {
        dirs.push(PathBuf::from(
            "/Applications/Cursor.app/Contents/Resources/app/bin",
        ));
        dirs.push(PathBuf::from(
            "/Applications/Grok Build.app/Contents/Resources/app/bin",
        ));
    }
    dirs
}

fn find_bin(name: &str) -> Option<PathBuf> {
    if let Some(p) = which(name) {
        return Some(p);
    }
    for dir in known_bin_dirs() {
        let candidate = dir.join(name);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return path
            .metadata()
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false);
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(target_os = "macos")]
fn grok_build_app_bundle() -> Option<PathBuf> {
    let mut candidates = vec![
        PathBuf::from("/Applications/Grok Build.app"),
        PathBuf::from("/Applications/Cursor.app"),
    ];
    if let Some(home) = dirs::home_dir() {
        candidates.push(home.join("Applications/Grok Build.app"));
        candidates.push(home.join("Applications/Cursor.app"));
    }
    candidates.into_iter().find(|p| p.is_dir())
}

/// Known agents for `save_agent_choice` / `install_pa_core`. Detection is best-effort.
pub fn detect_agents() -> Vec<AgentInfo> {
    let specs: [(&str, &str, &[&str], &str, &str); 3] = [
        (
            "cursor",
            "Grok Build",
            &["grok", "cursor-agent", "agent", "cursor"],
            "https://cursor.com/download",
            "Download Grok Build",
        ),
        (
            "claude",
            "Claude Code",
            &["claude"],
            "https://docs.anthropic.com/en/docs/claude-code/overview",
            "Install Claude Code",
        ),
        (
            "copilot",
            "GitHub Copilot CLI",
            &["copilot"],
            "https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli",
            "Install Copilot CLI",
        ),
    ];

    specs
        .into_iter()
        .map(|(id, label, bins, url, dl_label)| {
            let path = bins.iter().find_map(|b| find_bin(b));

            // PA's sidecar uses @cursor/sdk + browser login, not the shell CLI.
            // Treat the macOS app bundle as installed even when PATH is bare.
            #[cfg(target_os = "macos")]
            let path = if id == "cursor" && path.is_none() {
                grok_build_app_bundle()
            } else {
                path
            };

            AgentInfo {
                id: id.to_string(),
                label: label.to_string(),
                detected: path.is_some(),
                path: path.map(|p| p.display().to_string()),
                download_url: url.to_string(),
                download_label: dl_label.to_string(),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_three_agents() {
        let list = detect_agents();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].id, "cursor");
    }
}
