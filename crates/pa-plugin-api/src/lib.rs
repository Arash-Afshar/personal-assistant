//! Plugin contract shared by `pa-server` and (eventually) native plugins.

use serde::{Deserialize, Serialize};
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use thiserror::Error;

pub const API_VERSION: u32 = 1;

#[derive(Debug, Error)]
pub enum PluginError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("toml: {0}")]
    Toml(#[from] toml::de::Error),
    #[error("plugin at {0}: {1}")]
    Invalid(PathBuf, String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default = "default_api_version")]
    pub api_version: u32,
    #[serde(default)]
    pub ui: UiSection,
    #[serde(default)]
    pub agent: AgentSection,
    #[serde(default)]
    pub backend: BackendSection,
}

fn default_version() -> String {
    "0.1.0".into()
}
fn default_api_version() -> u32 {
    API_VERSION
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UiSection {
    #[serde(default = "default_entry")]
    pub entry: String,
    #[serde(default)]
    pub tile_symbol: String,
    #[serde(default)]
    pub tile_subtitle: String,
    /// Optional ESM module path relative to the plugin `web/` dir for in-shell
    /// mounting (e.g. `"todos.mjs"`). When set, the PA shell imports
    /// `/plugin/<id>/<shell_module>` instead of opening an iframe.
    #[serde(default)]
    pub shell_module: String,
    /// Optional stylesheet path relative to plugin `web/` (e.g. `"style.css"`).
    #[serde(default)]
    pub style: String,
}

fn default_entry() -> String {
    "web/index.html".into()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AgentSection {
    #[serde(default)]
    pub default_cwd: String,
    #[serde(default)]
    pub area: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackendSection {
    #[serde(default = "default_kind")]
    pub kind: String,
    /// Absolute path for static plugins that serve content outside the plugin dir
    /// (e.g. a large media tree beside the checkout).
    #[serde(default)]
    pub static_root: Option<String>,
    /// Upstream base URL for `kind = "http"` plugins (reverse-proxied under
    /// `/plugin/<id>/`). Example: `http://192.0.2.10:8090`.
    #[serde(default)]
    pub url: Option<String>,
    /// When true, allow `backend.url` to target loopback / link-local /
    /// private LAN addresses. Default false for safer OSS defaults.
    #[serde(default)]
    pub allow_private: bool,
    /// Path prefixes under `/api/<prefix>` that pa-server should reverse-proxy
    /// to plugin-api (e.g. `["example"]`).
    #[serde(default)]
    pub api_prefixes: Vec<String>,
}

impl Default for BackendSection {
    fn default() -> Self {
        Self {
            kind: default_kind(),
            static_root: None,
            url: None,
            allow_private: false,
            api_prefixes: Vec::new(),
        }
    }
}

fn default_kind() -> String {
    "static".into()
}

#[derive(Debug, Clone, Serialize)]
pub struct DiscoveredPlugin {
    pub manifest: PluginManifest,
    pub root: PathBuf,
}

/// Shared denylist for paths under `$HOME` that plugins and agent cwds must not use.
pub fn sensitive_home_segments() -> &'static [&'static str] {
    &[
        ".ssh",
        ".gnupg",
        ".password-store",
        ".aws",
        ".azure",
        ".gcloud",
        ".kube",
        ".docker",
        ".config",
        ".cursor",
        ".codex",
        ".netrc",
        ".npmrc",
        ".pypirc",
        ".local/share/keyrings",
        ".local/share",
        ".local/state/pa",
        ".mozilla",
        ".chromium",
        ".config/google-chrome",
        ".config/chromium",
        ".config/BraveSoftware",
        ".bitwarden",
        ".1password",
    ]
}

const MAX_PLUGIN_ID_LEN: usize = 64;

/// Plugin `id` values are URL path segments (`/plugin/<id>/…`).
pub fn validate_plugin_id(id: &str) -> Result<(), String> {
    let id = id.trim();
    if id.is_empty() {
        return Err("id is required".into());
    }
    if id.len() > MAX_PLUGIN_ID_LEN {
        return Err(format!("id must be at most {MAX_PLUGIN_ID_LEN} characters"));
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(
            "id must be ASCII letters, digits, hyphens, or underscores only".into(),
        );
    }
    Ok(())
}

/// User home directory (`$HOME`, or `/tmp` when unset).
pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn home_canonical() -> Result<PathBuf, String> {
    home_dir()
        .canonicalize()
        .map_err(|_| "cannot resolve home directory".into())
}

fn sensitive_canonical_prefixes(home_canon: &Path) -> Vec<PathBuf> {
    sensitive_home_segments()
        .iter()
        .map(|seg| {
            let p = home_canon.join(seg);
            if p.exists() {
                p.canonicalize().unwrap_or(p)
            } else {
                p
            }
        })
        .collect()
}

/// After lexical checks, ensure a **canonical** path stays under `$HOME` and off sensitive trees.
pub fn verify_canonical_under_home(canon: &Path, allow_home_directory: bool) -> Result<(), String> {
    let home_canon = home_canonical()?;
    if !allow_home_directory && canon == home_canon {
        return Err("path cannot be the entire home directory".into());
    }
    if !(canon == home_canon || canon.starts_with(&home_canon)) {
        return Err("path must be under your home directory".into());
    }
    for sens in sensitive_canonical_prefixes(&home_canon) {
        if canon == sens || canon.starts_with(&sens) {
            return Err("path points at a sensitive directory".into());
        }
    }
    Ok(())
}

/// Canonicalize `path` when possible (full path or nearest existing ancestor + suffix).
fn canonicalize_lexical_path(path: &Path) -> Result<PathBuf, String> {
    if path.exists() {
        return path
            .canonicalize()
            .map_err(|_| format!("cannot resolve path: {}", path.display()));
    }
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = path.to_path_buf();
    while !cur.as_os_str().is_empty() && !cur.exists() {
        suffix.push(
            cur.file_name()
                .ok_or_else(|| format!("cannot resolve path: {}", path.display()))?
                .to_os_string(),
        );
        if !cur.pop() {
            return Err(format!("cannot resolve path: {}", path.display()));
        }
    }
    if !cur.exists() {
        return Err(format!("cannot resolve path: {}", path.display()));
    }
    let mut canon = cur
        .canonicalize()
        .map_err(|_| format!("cannot resolve path: {}", path.display()))?;
    for comp in suffix.into_iter().rev() {
        canon.push(comp);
    }
    Ok(canon)
}

/// Absolute `static_root` must stay under $HOME and off sensitive trees (lexical + canonical).
pub fn validate_static_root(raw: &str) -> Result<PathBuf, String> {
    use std::path::{Component, PathBuf};
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("static_root is empty".into());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err("static_root must be an absolute path".into());
    }
    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("static_root must not contain '..'".into());
    }
    let home = home_dir();
    if path == home {
        return Err("static_root cannot be the entire home directory".into());
    }
    if !(path.starts_with(&home)) {
        return Err("static_root must be under your home directory".into());
    }
    for sens in sensitive_home_segments() {
        let p = home.join(sens);
        if path == p || path.starts_with(&p) {
            return Err("static_root points at a sensitive directory".into());
        }
    }
    if !path.is_dir() {
        return Err(format!("static_root is not a directory: {}", path.display()));
    }
    let canon = canonicalize_lexical_path(&path)?;
    verify_canonical_under_home(&canon, false)?;
    if !canon.is_dir() {
        return Err(format!("static_root is not a directory: {}", canon.display()));
    }
    Ok(canon)
}

/// Re-check a resolved path under `$HOME` when serving plugin static files (defense in depth).
pub fn verify_plugin_content_root(canon: &Path) -> Result<(), String> {
    verify_canonical_under_home(canon, false)
}

/// Canonicalize an existing project cwd and re-verify it stays under `$HOME` / off sensitive trees.
pub fn canonicalize_and_verify_project_cwd(path: &Path) -> Result<PathBuf, String> {
    if !path.exists() {
        return Ok(path.to_path_buf());
    }
    let canon = path
        .canonicalize()
        .map_err(|_| format!("cannot resolve cwd: {}", path.display()))?;
    verify_canonical_under_home(&canon, true)?;
    Ok(canon)
}

const LEGACY_PA_PRODUCT_SUBDIRS: &[&str] = &[
    "miniapp",
    "agent-runtime",
    "web",
    "scripts",
    "host",
    "packages",
    "ios",
];

/// PA checkout root (env override or `~/repos/pa-core`).
pub fn pa_core_checkout(home: &Path) -> PathBuf {
    for var in ["PA_REPO_ROOT", "PA_CORE_CWD", "PA_CORE_ROOT"] {
        if let Ok(v) = std::env::var(var) {
            let t = v.trim();
            if !t.is_empty() {
                return PathBuf::from(t);
            }
        }
    }
    home.join("repos").join("pa-core")
}

/// Remap discontinued PA product trees onto the live pa-core checkout.
/// Unrelated archive paths (e.g. tax folders under the archive) are left alone.
pub fn sanitize_agent_cwd(cwd: &str) -> String {
    let home = home_dir();
    let legacy = home.join("repos").join("pa");
    let archived = home.join("repos").join("pa-legacy-archived");
    let core = pa_core_checkout(&home);
    let path = PathBuf::from(cwd);
    let mut remap = path == legacy || path.starts_with(&legacy) || path == archived;
    if !remap {
        for sub in LEGACY_PA_PRODUCT_SUBDIRS {
            let p = archived.join(sub);
            if path == p || path.starts_with(&p) {
                remap = true;
                break;
            }
        }
    }
    if remap {
        return core.to_string_lossy().into_owned();
    }
    cwd.to_string()
}

/// Absolute agent/session cwd under `$HOME` (or the PA checkout), not a sensitive tree, no `..`.
pub fn validate_project_cwd(cwd: &str) -> Result<String, String> {
    use std::path::Component;
    let cwd = sanitize_agent_cwd(cwd.trim());
    if cwd.is_empty() {
        return Err("cwd is required".into());
    }
    let path = PathBuf::from(&cwd);
    if !path.is_absolute() {
        return Err("cwd must be an absolute path".into());
    }
    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("cwd must not contain '..'".into());
    }

    let home = home_dir();
    let pa_core = pa_core_checkout(&home);
    let under_home = path == home || path.starts_with(&home);
    let under_core = path == pa_core || path.starts_with(&pa_core);
    if !under_home && !under_core {
        return Err(
            "cwd must be under your home directory (or the PA checkout)".into(),
        );
    }
    for seg in sensitive_home_segments() {
        let sens = home.join(seg);
        if path == sens || path.starts_with(&sens) {
            return Err(
                "cwd points at a sensitive directory that agents may not use".into(),
            );
        }
    }
    let verified = canonicalize_and_verify_project_cwd(&path)?;
    Ok(verified.to_string_lossy().into_owned())
}

/// Validate `backend.url` for HTTP plugin backends.
///
/// Hostname backends that resolve to private, link-local, or metadata addresses require
/// `backend.allow_private = true`. DNS resolution failure does not reject the URL; lexical
/// hostname rules still apply.
pub fn validate_backend_url(raw: &str, allow_private: bool) -> Result<(), String> {
    use std::net::ToSocketAddrs;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("backend.url is empty".into());
    }
    let (scheme, rest) = trimmed
        .split_once("://")
        .ok_or_else(|| "backend.url must include a scheme (http:// or https://)".to_string())?;
    let scheme_l = scheme.to_ascii_lowercase();
    if scheme_l != "http" && scheme_l != "https" {
        return Err(format!(
            "backend.url scheme must be http or https (got {scheme})"
        ));
    }
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .trim();
    if authority.is_empty() {
        return Err("backend.url missing host".into());
    }
    // Strip optional userinfo and brackets from [IPv6].
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = if let Some(inner) = host_port
        .strip_prefix('[')
        .and_then(|s| s.split(']').next())
    {
        inner
    } else {
        host_port.split(':').next().unwrap_or(host_port)
    };
    if host.is_empty() {
        return Err("backend.url missing host".into());
    }
    let host_l = host.to_ascii_lowercase();
    if is_metadata_hostname(&host_l) {
        return Err("backend.url must not target cloud metadata hosts".into());
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_metadata_ip(&ip) {
            return Err("backend.url must not target cloud metadata addresses".into());
        }
        if !allow_private && is_restricted_ip(&ip) {
            return Err(
                "backend.url targets a private/loopback/link-local address; set backend.allow_private = true to opt in"
                    .into(),
            );
        }
    } else {
        if !allow_private
            && (host_l == "localhost"
                || host_l.ends_with(".localhost")
                || host_l.ends_with(".local")
                || host_l.ends_with(".internal"))
        {
            return Err(
                "backend.url targets a local hostname; set backend.allow_private = true to opt in"
                    .into(),
            );
        }
        if !allow_private {
            if let Ok(addrs) = (host.as_ref(), 0u16).to_socket_addrs() {
                for addr in addrs {
                    let ip = addr.ip();
                    if is_metadata_ip(&ip) {
                        return Err(
                            "backend.url must not target cloud metadata addresses".into(),
                        );
                    }
                    if is_restricted_ip(&ip) {
                        return Err(
                            "backend.url resolves to a private/loopback/link-local address; set backend.allow_private = true to opt in"
                                .into(),
                        );
                    }
                }
            }
        }
    }
    Ok(())
}

/// Build the upstream URL for an HTTP plugin proxy hop, rejecting userinfo
/// smuggling via `@` in path/query and re-validating the final URL.
pub fn build_http_proxy_url(
    upstream: &str,
    path: &str,
    query: Option<&str>,
    allow_private: bool,
) -> Result<String, String> {
    let upstream = upstream.trim_end_matches('/');
    validate_backend_url(upstream, allow_private)?;
    let req_path = if path.is_empty() {
        "/".to_string()
    } else if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };
    if req_path.contains('@') || query.is_some_and(|q| q.contains('@')) {
        return Err("plugin proxy path/query must not contain '@'".into());
    }
    let q = query
        .filter(|q| !q.is_empty())
        .map(|q| {
            if q.starts_with('?') {
                q.to_string()
            } else {
                format!("?{q}")
            }
        })
        .unwrap_or_default();
    let url = format!("{upstream}{req_path}{q}");
    validate_backend_url(&url, allow_private)?;
    Ok(url)
}

fn is_metadata_hostname(host_l: &str) -> bool {
    host_l == "metadata"
        || host_l == "metadata.google.internal"
        || host_l.ends_with(".metadata.google.internal")
        || host_l == "metadata.goog"
        || host_l.ends_with(".metadata.goog")
        || host_l == "instance-data"
        || host_l.ends_with(".instance-data")
}

fn is_metadata_ip(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.octets() == [169, 254, 169, 254] || v4.octets() == [100, 100, 100, 200]
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_metadata_ip(&IpAddr::V4(v4));
            }
            *v6 == "fd00:ec2::254".parse::<std::net::Ipv6Addr>().unwrap()
        }
    }
}

fn is_restricted_ip(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.octets()[0] == 0
        }
        IpAddr::V6(v6) => {
            // ::ffff:x.x.x.x must use the same private/loopback rules as IPv4.
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_restricted_ip(&IpAddr::V4(v4));
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_unique_local()
                || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

impl DiscoveredPlugin {
    pub fn web_root(&self) -> PathBuf {
        if let Some(sr) = &self.manifest.backend.static_root {
            if !sr.is_empty() {
                // Validated at discover time; fall back to plugin web/ if somehow unset.
                if let Ok(p) = validate_static_root(sr) {
                    return p;
                }
            }
        }
        self.root.join("web")
    }

    /// Always the plugin checkout's `web/` (shell modules), even when
    /// `static_root` overrides content serving.
    pub fn bundle_web_root(&self) -> PathBuf {
        self.root.join("web")
    }

    pub fn has_ui(&self) -> bool {
        // HTTP backends proxy an upstream app, so they always have a UI.
        self.http_upstream().is_some() || self.web_root().exists()
    }

    pub fn ui_path(&self) -> String {
        format!("/plugin/{}/", self.manifest.id)
    }

    pub fn shell_module(&self) -> Option<&str> {
        let m = self.manifest.ui.shell_module.trim();
        if m.is_empty() {
            None
        } else {
            Some(m)
        }
    }

    pub fn style_href(&self) -> Option<String> {
        let s = self.manifest.ui.style.trim();
        if s.is_empty() {
            None
        } else {
            Some(format!("/plugin/{}/{s}", self.manifest.id))
        }
    }

    /// Upstream base URL when this plugin is a reverse-proxied HTTP backend
    /// (`backend.kind = "http"`), else `None`.
    pub fn http_upstream(&self) -> Option<&str> {
        if self.manifest.backend.kind != "http" {
            return None;
        }
        self.manifest
            .backend
            .url
            .as_deref()
            .filter(|u| !u.trim().is_empty())
    }

    pub fn api_prefixes(&self) -> impl Iterator<Item = &str> {
        self.manifest
            .backend
            .api_prefixes
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
    }
}

pub fn load_manifest(path: &Path) -> Result<PluginManifest, PluginError> {
    let text = fs::read_to_string(path)?;
    let m: PluginManifest = toml::from_str(&text)?;
    validate_plugin_id(&m.id).map_err(|msg| PluginError::Invalid(path.to_path_buf(), msg))?;
    if m.api_version != API_VERSION {
        return Err(PluginError::Invalid(
            path.to_path_buf(),
            format!(
                "unsupported api_version {} (need {API_VERSION})",
                m.api_version
            ),
        ));
    }
    Ok(m)
}

/// Discover plugins: each immediate child directory with `plugin.toml`.
pub fn discover_plugins(dirs: &[PathBuf]) -> Result<Vec<DiscoveredPlugin>, PluginError> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for dir in dirs {
        if !dir.is_dir() {
            continue;
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let root = entry.path();
            let manifest_path = root.join("plugin.toml");
            if !manifest_path.is_file() {
                continue;
            }
            let mut manifest = load_manifest(&manifest_path)?;
            if let Some(sr) = manifest.backend.static_root.clone() {
                if !sr.trim().is_empty() {
                    match validate_static_root(&sr) {
                        Ok(_) => {}
                        // A static_root that simply hasn't been built yet
                        // (e.g. a landing page / app preview on another
                        // branch) must not take the whole server down —
                        // skip just this plugin and keep booting. Other
                        // validation failures (outside $HOME, sensitive
                        // dirs, '..') stay fatal.
                        Err(msg) if msg.contains("is not a directory") => {
                            eprintln!(
                                "pa-plugin-api: skipping plugin at {}: static_root not built yet ({msg})",
                                root.display()
                            );
                            continue;
                        }
                        Err(msg) => {
                            return Err(PluginError::Invalid(
                                root.clone(),
                                format!("static_root: {msg}"),
                            ));
                        }
                    }
                } else {
                    manifest.backend.static_root = None;
                }
            }
            if !manifest.agent.default_cwd.trim().is_empty() {
                manifest.agent.default_cwd =
                    validate_project_cwd(&manifest.agent.default_cwd).map_err(|msg| {
                        PluginError::Invalid(root.clone(), format!("agent.default_cwd: {msg}"))
                    })?;
            }
            if manifest.backend.kind == "http" {
                let url = manifest
                    .backend
                    .url
                    .as_deref()
                    .unwrap_or("")
                    .trim();
                validate_backend_url(url, manifest.backend.allow_private).map_err(|msg| {
                    PluginError::Invalid(root.clone(), format!("backend.url: {msg}"))
                })?;
            }
            for prefix in &manifest.backend.api_prefixes {
                let p = prefix.trim();
                if p.is_empty()
                    || p.contains('/')
                    || p.contains('.')
                    || !p
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                {
                    return Err(PluginError::Invalid(
                        root,
                        format!("invalid api_prefixes entry '{prefix}'"),
                    ));
                }
            }
            if let Some(module) = Some(manifest.ui.shell_module.trim()).filter(|s| !s.is_empty()) {
                if module.contains("..") || module.starts_with('/') {
                    return Err(PluginError::Invalid(
                        root,
                        "ui.shell_module must be a relative path under web/".into(),
                    ));
                }
            }
            if !seen.insert(manifest.id.clone()) {
                return Err(PluginError::Invalid(
                    root,
                    format!("duplicate plugin id '{}'", manifest.id),
                ));
            }
            out.push(DiscoveredPlugin { manifest, root });
        }
    }
    out.sort_by(|a, b| a.manifest.id.cmp(&b.manifest.id));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_minimal_manifest() {
        let text = r#"
id = "example"
name = "Example"
api_version = 1
[ui]
tile_symbol = "☑"
shell_module = "example.mjs"
style = "style.css"
[backend]
kind = "static"
api_prefixes = ["example"]
"#;
        let m: PluginManifest = toml::from_str(text).unwrap();
        assert_eq!(m.id, "example");
        assert_eq!(m.backend.kind, "static");
        assert_eq!(m.ui.shell_module, "example.mjs");
        assert_eq!(m.backend.api_prefixes, vec!["example"]);
    }

    #[test]
    fn rejects_metadata_backend_url() {
        let err = validate_backend_url("http://169.254.169.254/latest", false).unwrap_err();
        assert!(err.contains("metadata"));
    }

    #[test]
    fn rejects_userinfo_smuggled_metadata_host() {
        // Concatenating a public base with `/@169.254…` yields userinfo@host.
        let smuggled = "https://example.com@169.254.169.254/latest/meta-data/";
        let err = validate_backend_url(smuggled, false).unwrap_err();
        assert!(err.contains("metadata") || err.contains("private") || err.contains("loopback"));
    }

    #[test]
    fn private_backend_url_requires_opt_in() {
        assert!(validate_backend_url("http://10.0.0.1:8090", false).is_err());
        assert!(validate_backend_url("http://10.0.0.1:8090", true).is_ok());
        assert!(validate_backend_url("http://127.0.0.1:8090", true).is_ok());
    }

    #[test]
    fn public_backend_url_ok() {
        assert!(validate_backend_url("https://example.com/app", false).is_ok());
    }

    #[test]
    fn rejects_private_ipv6_without_opt_in() {
        assert!(validate_backend_url("http://[::1]:8090", false).is_err());
        assert!(validate_backend_url("http://[fc00::1]:8090", false).is_err());
        assert!(validate_backend_url("http://[fe80::1]:8090", false).is_err());
        assert!(validate_backend_url("http://[::1]:8090", true).is_ok());
        // IPv4-mapped IPv6 must not bypass private/loopback checks.
        assert!(validate_backend_url("http://[::ffff:127.0.0.1]:8090", false).is_err());
        assert!(validate_backend_url("http://[::ffff:10.0.0.1]:8090", false).is_err());
        assert!(validate_backend_url("http://[::ffff:127.0.0.1]:8090", true).is_ok());
    }

    #[test]
    fn rejects_metadata_ipv6_backend() {
        assert!(validate_backend_url("http://[fd00:ec2::254]/", false).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_static_root_escape() {
        use std::fs;
        use std::os::unix::fs::symlink;
        let home = home_dir();
        let base = home.join(format!(
            "pa-static-root-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let link = base.join("linked-root");
        symlink("/etc", &link).unwrap();
        let err = validate_static_root(link.to_str().unwrap()).unwrap_err();
        assert!(err.contains("home") || err.contains("sensitive") || err.contains("resolve"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_invalid_plugin_id() {
        assert!(validate_plugin_id("").is_err());
        assert!(validate_plugin_id("../escape").is_err());
        assert!(validate_plugin_id("has.dots").is_err());
        assert!(validate_plugin_id("ok_plugin-1").is_ok());
    }

    #[test]
    fn http_proxy_url_rejects_at_sign_userinfo_smuggling() {
        let err = build_http_proxy_url(
            "https://example.com",
            "@169.254.169.254/latest",
            None,
            false,
        )
        .unwrap_err();
        assert!(err.contains('@'), "{err}");
    }

    #[test]
    fn http_proxy_url_allows_normal_public_path() {
        let url = build_http_proxy_url("https://example.com", "app/index.html", None, false)
            .unwrap();
        assert_eq!(url, "https://example.com/app/index.html");
    }

    #[test]
    fn sensitive_home_segments_match_json_contract() {
        let json: Vec<String> =
            serde_json::from_str(include_str!("../sensitive_home_segments.json")).unwrap();
        let rust: Vec<&str> = sensitive_home_segments().to_vec();
        assert_eq!(
            json,
            rust,
            "update sensitive_home_segments.json and sensitive_home_segments() together"
        );
    }

    #[test]
    fn validate_project_cwd_rejects_relative() {
        assert!(validate_project_cwd("repos/my-app").is_err());
    }

    #[test]
    fn validate_project_cwd_rejects_ssh() {
        let cwd = home_dir().join(".ssh");
        assert!(validate_project_cwd(cwd.to_str().unwrap()).is_err());
    }

    #[test]
    fn validate_project_cwd_accepts_repos_under_home() {
        let cwd = home_dir().join("repos").join("my-app");
        assert!(validate_project_cwd(cwd.to_str().unwrap()).is_ok());
    }

    #[test]
    fn sanitize_agent_cwd_remaps_legacy_pa_tree() {
        let home = home_dir();
        let legacy = home.join("repos").join("pa").join("web");
        let core = pa_core_checkout(&home);
        assert_eq!(sanitize_agent_cwd(legacy.to_str().unwrap()), core.display().to_string());
    }
}
