//! Optional Git init / autocommit for the installed PA Core tree.

use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub installed: bool,
    pub path: Option<String>,
    pub repo_initialized: bool,
    pub dirty: bool,
    pub download_url: String,
    pub install_hint: String,
}

fn which_git() -> Option<String> {
    let output = Command::new("which").arg("git").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn run_git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .map_err(|e| format!("git {}: {e}", args.join(" ")))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git {}: {err}", args.join(" ")));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn platform_git_install() -> (String, String) {
    if cfg!(target_os = "macos") {
        (
            "https://git-scm.com/download/mac".to_string(),
            "Install via Xcode CLT (`xcode-select --install`) or Homebrew (`brew install git`)."
                .to_string(),
        )
    } else {
        (
            "https://git-scm.com/download/linux".to_string(),
            "Install with your package manager, e.g. `sudo pacman -S git` or `sudo apt install git`."
                .to_string(),
        )
    }
}

/// Placeholder for dashboard snapshot polls (use `status` / git commands when needed).
pub fn idle_for_snapshot() -> GitStatus {
    let (download_url, install_hint) = platform_git_install();
    GitStatus {
        installed: false,
        path: None,
        repo_initialized: false,
        dirty: false,
        download_url,
        install_hint,
    }
}

pub fn status(install_dir: Option<&Path>) -> GitStatus {
    let (download_url, install_hint) = platform_git_install();

    let path = which_git();
    let installed = path.is_some();
    let mut repo_initialized = false;
    let mut dirty = false;

    if installed {
        if let Some(dir) = install_dir {
            if dir.join(".git").exists() {
                repo_initialized = true;
                dirty = run_git(dir, &["status", "--porcelain"])
                    .map(|s| !s.is_empty())
                    .unwrap_or(false);
            }
        }
    }

    GitStatus {
        installed,
        path,
        repo_initialized,
        dirty,
        download_url,
        install_hint,
    }
}

pub fn init_and_commit(dir: &Path, message: &str) -> Result<(), String> {
    if which_git().is_none() {
        return Err("Git is not installed".into());
    }
    if !dir.join(".git").exists() {
        run_git(dir, &["init"])?;
        let _ = run_git(dir, &["config", "user.email", "pa-host@localhost"]);
        let _ = run_git(dir, &["config", "user.name", "PA Host"]);
    }
    run_git(dir, &["add", "-A"])?;
    let porcelain = run_git(dir, &["status", "--porcelain"])?;
    if porcelain.is_empty() {
        return Ok(());
    }
    run_git(dir, &["commit", "-m", message])?;
    Ok(())
}

pub fn commit_if_dirty(dir: &Path, message: &str) -> Result<bool, String> {
    if which_git().is_none() || !dir.join(".git").exists() {
        return Ok(false);
    }
    run_git(dir, &["add", "-A"])?;
    let porcelain = run_git(dir, &["status", "--porcelain"])?;
    if porcelain.is_empty() {
        return Ok(false);
    }
    run_git(dir, &["commit", "-m", message])?;
    Ok(true)
}

/// Best-effort platform install instruction opener (does not silently install packages).
pub fn open_install_page() -> Result<String, String> {
    let st = status(None);
    let url = crate::path_safety::allowed_browser_url(&st.download_url)?;
    open::that_detached(url).map_err(|e| format!("open browser: {e}"))?;
    Ok(st.install_hint)
}
