//! Browser URLs and folder opens from Host — defense in depth when config or
//! tsnet status is tampered. Folder rules reuse `pa_plugin_api::validate_project_cwd`.

use std::path::PathBuf;

/// Same allowlist as `open_external` — blocks `file:`, `javascript:`, etc.
pub fn allowed_browser_url(url: &str) -> Result<&str, String> {
    let url = url.trim();
    if url.starts_with("http://")
        || url.starts_with("https://")
        || url.starts_with("mailto:")
    {
        Ok(url)
    } else {
        Err("only http(s) and mailto links may be opened".into())
    }
}

/// Folder paths the Host may open in the system file manager (install dir, etc.).
pub fn safe_user_folder(raw: &str) -> Result<PathBuf, String> {
    let verified = pa_plugin_api::validate_project_cwd(raw)?;
    Ok(PathBuf::from(verified))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_http_urls() {
        assert!(allowed_browser_url("file:///etc/passwd").is_err());
        assert!(allowed_browser_url("javascript:alert(1)").is_err());
        assert!(allowed_browser_url("https://example.com").is_ok());
    }

    #[test]
    fn rejects_sensitive_under_home() {
        let home = pa_plugin_api::home_dir();
        let ssh = home.join(".ssh");
        assert!(safe_user_folder(ssh.to_str().unwrap()).is_err());
    }
}