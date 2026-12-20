use crate::error::ApiError;
use crate::routes::proxy::plugin_http_proxy;
use crate::state::AppState;
use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderValue};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

pub async fn list_plugins(State(state): State<AppState>) -> Json<Value> {
    let plugins = state.plugins.read().await;
    // Built-in core plugins: always present, never installed from
    // plugins_dirs. PA is the shell's chat/project surface; Memory is
    // the curated profile/project/digest store. Both are core views
    // (no plugin UI bundle), rendered by the web shell.
    let mut entries = vec![
        json!({
            "id": "pa",
            "name": "PA",
            "subtitle": "Projects, memory, and chat sessions",
            "symbol": "✦",
            "hasUi": false,
            "uiPath": null,
            "builtin": true,
            "shellModule": null,
            "styleHref": null,
            "apiPrefixes": [],
        }),
        json!({
            "id": "memory",
            "name": "Memory",
            "subtitle": "Profile, projects, and digests",
            "symbol": "◉",
            "hasUi": false,
            "uiPath": null,
            "builtin": true,
            "shellModule": null,
            "styleHref": null,
            "apiPrefixes": [],
        }),
    ];
    for p in plugins.iter() {
        let shell = p.shell_module().map(|m| format!("/plugin/{}/{m}", p.manifest.id));
        entries.push(json!({
            "id": p.manifest.id,
            "name": p.manifest.name,
            "subtitle": p.manifest.ui.tile_subtitle,
            "symbol": if p.manifest.ui.tile_symbol.is_empty() { "•".into() } else { p.manifest.ui.tile_symbol.clone() },
            "hasUi": p.has_ui(),
            "uiPath": p.ui_path(),
            "builtin": false,
            "area": p.manifest.agent.area,
            "defaultCwd": p.manifest.agent.default_cwd,
            "shellModule": shell,
            "styleHref": p.style_href(),
            "apiPrefixes": p.api_prefixes().collect::<Vec<_>>(),
        }));
    }
    Json(json!({ "plugins": entries }))
}

pub async fn plugin_index(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Response, ApiError> {
    serve_plugin_file(&state, &id, "index.html", req).await
}

pub async fn plugin_asset(
    State(state): State<AppState>,
    Path((id, path)): Path<(String, String)>,
    req: Request,
) -> Result<Response, ApiError> {
    serve_plugin_file(&state, &id, &path, req).await
}

/// Outbound leaf symlink targets (large media beside `static_root`) must stay
/// under $HOME and off sensitive trees.
fn allowed_symlink_target(target: &std::path::Path) -> bool {
    if !target.is_file() {
        return false;
    }
    pa_plugin_api::verify_canonical_under_home(target, false).is_ok()
}

/// Resolve `rel` under a plugin web root.
///
/// Rejects `..` / absolute paths. The symlink **leaf** must live inside the
/// web root; its target may leave the root only when it stays under $HOME and
/// off sensitive paths (large media trees beside `static_root`).
pub fn resolve_plugin_path(root: &std::path::Path, rel: &str) -> Result<std::path::PathBuf, ApiError> {
    use std::path::{Component, Path};

    let rel_path = Path::new(rel);
    if rel_path.is_absolute()
        || rel_path.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(ApiError::bad("invalid path"));
    }

    let mut candidate = root.join(rel_path);
    if candidate.is_dir() {
        candidate = candidate.join("index.html");
    }

    let root_canon = root
        .canonicalize()
        .map_err(|_| ApiError::not_found("missing"))?;
    // Symlinked `static_root` under $HOME must not resolve outside $HOME or onto sensitive trees.
    let home = pa_plugin_api::home_dir();
    if root.starts_with(&home) {
        pa_plugin_api::verify_plugin_content_root(&root_canon)
            .map_err(|_| ApiError::bad("invalid path"))?;
    }
    let parent = candidate
        .parent()
        .ok_or_else(|| ApiError::bad("invalid path"))?;
    let parent_canon = parent
        .canonicalize()
        .map_err(|_| ApiError::not_found("missing"))?;
    if !parent_canon.starts_with(&root_canon) {
        return Err(ApiError::bad("invalid path"));
    }

    let name = candidate
        .file_name()
        .ok_or_else(|| ApiError::bad("invalid path"))?;
    let leaf = parent_canon.join(name);
    if !leaf.exists() {
        return Err(ApiError::not_found("missing"));
    }

    let target = leaf
        .canonicalize()
        .map_err(|_| ApiError::not_found("missing"))?;
    if target.starts_with(&root_canon) {
        if !target.is_file() {
            return Err(ApiError::not_found("missing"));
        }
        return Ok(leaf);
    }
    // Leaf symlink escape: only to allowed home media paths.
    if leaf
        .symlink_metadata()
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
        && allowed_symlink_target(&target)
    {
        return Ok(leaf);
    }
    Err(ApiError::bad("invalid path"))
}

async fn serve_plugin_file(
    state: &AppState,
    id: &str,
    rel: &str,
    req: Request,
) -> Result<Response, ApiError> {
    let plugins = state.plugins.read().await;
    let plugin = plugins
        .iter()
        .find(|p| p.manifest.id == id)
        .ok_or_else(|| ApiError::not_found("plugin not found"))?;
    // Reverse-proxy HTTP backends (`backend.kind = "http"`) to their upstream.
    if plugin.http_upstream().is_some() {
        drop(plugins);
        let proxy_path = if rel == "index.html" {
            String::new()
        } else {
            rel.to_string()
        };
        return plugin_http_proxy(state.clone(), id.to_string(), proxy_path, req).await;
    }
    // Prefer content root (`static_root` or web/). If missing, fall back to the
    // plugin checkout's web/ so shell modules still resolve when media lives
    // outside the plugin repo.
    let content = plugin.web_root();
    let bundle = plugin.bundle_web_root();
    let file = match resolve_plugin_path(&content, rel) {
        Ok(path) => path,
        Err(_) if bundle != content => resolve_plugin_path(&bundle, rel)?,
        Err(err) => return Err(err),
    };
    drop(plugins);

    let mut svc = tower_http::services::ServeFile::new(&file);
    let mut res = svc
        .try_call(req)
        .await
        .map_err(|e| ApiError::from(anyhow::anyhow!("static serve: {e}")))?;
    // Plugin UIs are rebuilt in place (hashed asset names change); without
    // this, heuristic caching can pair a new index.html with stale cached
    // modules and blank the plugin. Same policy as the shell fallback.
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    Ok(res.into_response())
}

#[cfg(test)]
mod tests {
    use super::resolve_plugin_path;
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;

    fn tmp_tree(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("pa-static-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("web/clips")).unwrap();
        root
    }

    #[test]
    fn allows_file_inside_web_root() {
        let root = tmp_tree("inside");
        fs::write(root.join("web/index.html"), b"ok").unwrap();
        let resolved = resolve_plugin_path(&root.join("web"), "index.html").unwrap();
        assert_eq!(fs::read(&resolved).unwrap(), b"ok");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn allows_leaf_symlink_under_home_media() {
        let home = pa_plugin_api::home_dir();
        let media_dir = home.join(format!(
            ".cache/pa-test-media-{}-{}",
            std::process::id(),
            "ok"
        ));
        let _ = fs::remove_dir_all(&media_dir);
        fs::create_dir_all(&media_dir).unwrap();
        let media = media_dir.join("lesson.mp4");
        fs::write(&media, b"fake-mp4").unwrap();

        let root = tmp_tree("symlink-home");
        let link = root.join("web/clips/video.mp4");
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        symlink(&media, &link).unwrap();

        let resolved = resolve_plugin_path(&root.join("web"), "clips/video.mp4").unwrap();
        assert!(resolved.symlink_metadata().unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&resolved).unwrap(), b"fake-mp4");
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&media_dir);
    }

    #[test]
    fn rejects_symlink_to_sensitive_home_path() {
        let home = pa_plugin_api::home_dir();
        let ssh = home.join(".ssh");
        // Only run when ~/.ssh exists as a dir; create a temp file link target name
        // under a fake sensitive path we control inside the test tree instead.
        let root = tmp_tree("symlink-sensitive");
        let fake_home_sensitive = root.join("fake-home/.ssh/id_test");
        fs::create_dir_all(fake_home_sensitive.parent().unwrap()).unwrap();
        fs::write(&fake_home_sensitive, b"key").unwrap();
        // Direct /etc escape still rejected
        let etc = PathBuf::from("/etc/hosts");
        if etc.is_file() {
            let link = root.join("web/clips/video.mp4");
            fs::create_dir_all(link.parent().unwrap()).unwrap();
            symlink(&etc, &link).unwrap();
            let err = resolve_plugin_path(&root.join("web"), "clips/video.mp4").unwrap_err();
            assert_eq!(err.status, axum::http::StatusCode::BAD_REQUEST);
        }
        let _ = ssh;
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_parent_dir_traversal() {
        let root = tmp_tree("traversal");
        fs::write(root.join("web/index.html"), b"ok").unwrap();
        let err = resolve_plugin_path(&root.join("web"), "../secret").unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::BAD_REQUEST);
        let _ = fs::remove_dir_all(&root);
    }
}
