mod agents;
mod cursor_auth;
mod git_ops;
mod install;
mod path_safety;
mod qr;
mod service;
mod storage;
mod state;
mod tailscale;
mod voice_model;

use agents::AgentInfo;
use git_ops::GitStatus;
use serde::Serialize;
use state::HostConfig;
use std::path::PathBuf;
use std::time::Duration;
use tailscale::TailscaleStatus;
use voice_model::VoiceModelStatus;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;

/// Dashboard / setup poll payload. Legacy wizard fields (`agents`, `tailscale`, `voice_model`, `git`)
/// are idle placeholders on `get_snapshot`; use the deferred Tauri commands in `host/README.md` instead.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppSnapshot {
    config: Option<HostConfig>,
    /// Always empty on `get_snapshot` — use `list_agents`.
    agents: Vec<AgentInfo>,
    /// Idle placeholder on `get_snapshot` — use `probe_tailscale` / `ensure_tailscale`.
    tailscale: TailscaleStatus,
    /// Idle placeholder on `get_snapshot` — use `probe_voice_model` / `ensure_voice_model`.
    voice_model: VoiceModelStatus,
    /// Idle placeholder on `get_snapshot` — use `git_status`.
    git: GitStatus,
    service: service::ServiceStatus,
    public_url: String,
    /// HTTPS URL with `#pair=<token>` so a phone camera scan opens + pairs.
    pair_url: String,
    qr_svg: Option<String>,
    default_install_dir: String,
    /// Device pairing token (`~/.local/state/pa/device.token`) when present.
    pair_token: Option<String>,
}

fn resource_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().resource_dir().ok()
}

fn install_dir_from_cfg() -> Option<PathBuf> {
    state::load_config().map(|c| PathBuf::from(c.install_dir))
}

fn read_device_token() -> Option<String> {
    let path = state::pa_state_root().join("device.token");
    let raw = std::fs::read_to_string(path).ok()?;
    let t = raw.trim().to_string();
    if t.is_empty() {
        None
    } else {
        Some(t)
    }
}

fn pairing_url(public_url: &str) -> String {
    let base = public_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return "http://127.0.0.1:8788".into();
    }
    match read_device_token() {
        Some(token) => format!("{base}/#pair={token}"),
        None => base.to_string(),
    }
}

fn snapshot(_app: &AppHandle) -> AppSnapshot {
    let config = state::load_config();
    let public_url = tailscale::public_pa_url();
    let pair_url = pairing_url(&public_url);
    let qr_svg = qr::url_qr_svg(&pair_url).ok();
    let service = service::status(public_url.clone());
    AppSnapshot {
        config,
        agents: Vec::new(),
        tailscale: tailscale::idle_for_snapshot(),
        voice_model: voice_model::idle_for_snapshot(),
        git: git_ops::idle_for_snapshot(),
        service,
        public_url,
        pair_url,
        qr_svg,
        default_install_dir: state::default_install_dir_suggestion()
            .display()
            .to_string(),
        pair_token: read_device_token(),
    }
}

fn setup_ready(snap: &AppSnapshot) -> bool {
    let install_ok = snap
        .config
        .as_ref()
        .map(|c| !c.install_dir.trim().is_empty() && !c.uninstalled)
        .unwrap_or(false);
    let has_pair = snap.pair_token.as_ref().is_some_and(|t| !t.trim().is_empty());
    let url_ok = !snap.public_url.trim().is_empty() || !snap.pair_url.trim().is_empty();
    install_ok && snap.service.health_ok && has_pair && url_ok
}

fn join_blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> impl std::future::Future<Output = Result<T, String>> {
    async move {
        tauri::async_runtime::spawn_blocking(f)
            .await
            .map_err(|e| format!("background task failed: {e}"))?
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn get_snapshot(app: AppHandle) -> AppSnapshot {
    snapshot(&app)
}

#[tauri::command]
fn mark_setup_complete(app: AppHandle) -> Result<AppSnapshot, String> {
    let snap = snapshot(&app);
    if !setup_ready(&snap) {
        return Err(
            "Setup not ready yet — need healthy PA, install folder in Host config, and a pair token."
                .into(),
        );
    }
    let mut cfg = snap
        .config
        .clone()
        .ok_or_else(|| "no Host config — set installDir in ~/.local/state/pa-host/config.json".to_string())?;
    cfg.onboarding_complete = true;
    cfg.uninstalled = false;
    state::save_config(&cfg)?;
    Ok(snapshot(&app))
}

#[tauri::command]
fn list_agents() -> Vec<AgentInfo> {
    agents::detect_agents()
}

#[tauri::command]
fn probe_tailscale() -> TailscaleStatus {
    tailscale::probe()
}

#[tauri::command]
async fn ensure_tailscale() -> Result<TailscaleStatus, String> {
    join_blocking(tailscale::ensure_installed).await
}

#[tauri::command]
async fn tailscale_login() -> Result<TailscaleStatus, String> {
    join_blocking(|| tailscale::login_and_wait(|_pct, _label| {})).await
}

#[tauri::command]
fn probe_voice_model() -> VoiceModelStatus {
    voice_model::probe(install_dir_opt().as_deref())
}

#[tauri::command]
async fn ensure_voice_model() -> Result<VoiceModelStatus, String> {
    join_blocking(move || voice_model::ensure(install_dir_opt().as_deref())).await
}

fn install_dir_opt() -> Option<PathBuf> {
    state::load_config().and_then(|c| {
        let p = PathBuf::from(c.install_dir.trim());
        if p.as_os_str().is_empty() {
            None
        } else {
            Some(p)
        }
    })
}

#[tauri::command]
async fn cursor_auth_status() -> Result<serde_json::Value, String> {
    let dir = install_dir_opt();
    join_blocking(move || cursor_auth::status(dir.as_deref())).await
}

/// One-shot Cursor browser sign-in: get URL → open browser → wait for completion.
#[tauri::command]
async fn cursor_sign_in() -> Result<serde_json::Value, String> {
    let dir = install_dir_opt();
    join_blocking(move || {
        cursor_auth::login_flow(dir.as_deref(), |url| {
            if let Ok(safe) = path_safety::allowed_browser_url(url) {
                let _ = open::that_detached(safe);
            }
        })
    })
    .await
}

#[tauri::command]
async fn cursor_auth_login_cancel() -> Result<serde_json::Value, String> {
    let dir = install_dir_opt();
    join_blocking(move || cursor_auth::login_cancel(dir.as_deref())).await
}

#[tauri::command]
fn git_status() -> GitStatus {
    git_ops::status(install_dir_from_cfg().as_deref())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallProgress {
    files_extracted: usize,
    message: String,
    config: HostConfig,
}

fn fs_create_parent(dir: &PathBuf) -> Result<(), String> {
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create parent: {e}"))?;
    }
    Ok(())
}

/// Heavy extract/npm work must not run on the UI/async thread (macOS beachball).
#[tauri::command]
async fn install_pa_core(
    app: AppHandle,
    install_dir: String,
    agent_id: String,
) -> Result<InstallProgress, String> {
    let zip = install::resolve_bundle_zip(resource_dir(&app))?;
    let voice_enabled = state::load_config()
        .map(|c| c.voice_enabled)
        .unwrap_or(false);
    join_blocking(move || {
        let dir = PathBuf::from(install_dir.trim());
        if dir.as_os_str().is_empty() {
            return Err("install folder is required".into());
        }
        fs_create_parent(&dir)?;
        let files = install::extract_zip(&zip, &dir)?;
        install::post_extract_fixups(&dir)?;
        state::write_pa_config(&dir, agent_id.trim(), voice_enabled)?;
        service::prepare_sidecar(&dir)?;

        let mut cfg = HostConfig::new(dir.display().to_string(), agent_id.trim());
        cfg.uninstalled = false;
        cfg.voice_enabled = voice_enabled;
        state::save_config(&cfg)?;

        if git_ops::status(Some(&dir)).installed {
            let _ = git_ops::init_and_commit(&dir, "Initial PA install via PA Host");
        }

        Ok(InstallProgress {
            files_extracted: files,
            message: format!("Extracted {files} files to {}", dir.display()),
            config: cfg,
        })
    })
    .await
}

fn finish_onboarding_inner(app: &AppHandle) -> Result<AppSnapshot, String> {
    let mut cfg = state::load_config()
        .ok_or_else(|| "no install config — finish directory step first".to_string())?;
    let dir = PathBuf::from(&cfg.install_dir);

    let _ = crate::tailscale::ensure_installed();

    // Keep config.toml in sync with the voice-model choice.
    state::write_pa_config(&dir, &cfg.agent_id, cfg.voice_enabled)?;

    let log = service::start_or_restart(&dir, true)?;

    for _ in 0..20 {
        std::thread::sleep(Duration::from_millis(400));
        let s = service::status(tailscale::public_pa_url());
        if s.health_ok {
            break;
        }
    }

    let _ = git_ops::commit_if_dirty(&dir, "PA Host: after start");
    cfg.onboarding_complete = true;
    cfg.uninstalled = false;
    state::save_config(&cfg)?;

    let mut snap = snapshot(app);
    if !snap.service.health_ok && !log.is_empty() {
        snap.service.errors.insert(0, log);
    }
    Ok(snap)
}

#[tauri::command]
async fn finish_onboarding(app: AppHandle) -> Result<AppSnapshot, String> {
    let app2 = app.clone();
    join_blocking(move || finish_onboarding_inner(&app2)).await
}

/// Legacy CLI: mark onboarding complete and restart services when voice toggle changes.
#[tauri::command]
async fn complete_onboarding(app: AppHandle) -> Result<AppSnapshot, String> {
    join_blocking(move || {
        let mut cfg = state::load_config()
            .ok_or_else(|| "no install config — finish Start step first".to_string())?;
        cfg.onboarding_complete = true;
        cfg.uninstalled = false;
        state::save_config(&cfg)?;
        let dir = PathBuf::from(&cfg.install_dir);
        let _ = state::write_pa_config(&dir, &cfg.agent_id, cfg.voice_enabled);
        // Reload voice_enabled into the running stack when the user just toggled it.
        let _ = service::start_or_restart(&dir, true);
        Ok(snapshot(&app))
    })
    .await
}

#[tauri::command]
async fn restart_service(app: AppHandle) -> Result<AppSnapshot, String> {
    join_blocking(move || {
        let cfg = state::load_config().ok_or_else(|| "not installed".to_string())?;
        let dir = PathBuf::from(&cfg.install_dir);
        let _ = git_ops::commit_if_dirty(&dir, "PA Host: before restart");
        let log = service::start_or_restart(&dir, true)?;
        let mut snap = snapshot(&app);
        if !snap.service.health_ok && !log.is_empty() {
            snap.service.errors.insert(0, log);
        }
        Ok(snap)
    })
    .await
}

#[tauri::command]
async fn uninstall_pa(app: AppHandle) -> Result<AppSnapshot, String> {
    join_blocking(move || {
        let cfg = state::load_config().ok_or_else(|| "nothing to uninstall".to_string())?;
        let dir = PathBuf::from(&cfg.install_dir);
        let _ = git_ops::commit_if_dirty(&dir, "PA Host: before uninstall");
        let _ = service::uninstall(&cfg)?;
        Ok(snapshot(&app))
    })
    .await
}

#[tauri::command]
async fn set_voice_enabled(enabled: bool) -> Result<HostConfig, String> {
    join_blocking(move || {
        if enabled {
            voice_model::ensure(install_dir_opt().as_deref())?;
        }
        let mut cfg = state::load_config().unwrap_or_else(|| HostConfig::new("", ""));
        cfg.voice_enabled = enabled;
        state::save_config(&cfg)?;
        if !cfg.install_dir.trim().is_empty() {
            let dir = PathBuf::from(&cfg.install_dir);
            let _ = state::write_pa_config(&dir, &cfg.agent_id, enabled);
        }
        Ok(cfg)
    })
    .await
}

fn open_path_detached(path: impl AsRef<std::ffi::OsStr>) -> Result<(), String> {
    // `open::that` can wait on the launched process and beachball the UI.
    open::that_detached(path).map_err(|e| format!("open: {e}"))
}

#[tauri::command]
fn open_pa_url() -> Result<(), String> {
    let url = pairing_url(&tailscale::public_pa_url());
    open_path_detached(&url)
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let url = path_safety::allowed_browser_url(&url)?;
    open_path_detached(url)
}

#[tauri::command]
fn open_install_dir() -> Result<(), String> {
    let cfg = state::load_config().ok_or_else(|| "no install dir".to_string())?;
    let path = cfg
        .last_install_dir
        .filter(|_| cfg.uninstalled)
        .unwrap_or(cfg.install_dir);
    let path = path_safety::safe_user_folder(&path)?;
    open_path_detached(&path)
}

/// Folder picker must not use `blocking_pick_folder` on the async command
/// thread — that freezes the macOS cursor. Use the callback API and wait off
/// the UI/async worker without blocking the main thread.
#[tauri::command]
async fn pick_install_directory(app: AppHandle) -> Result<Option<String>, String> {
    let default = state::default_install_dir_suggestion();
    let start = default
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("/"));

    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    app.dialog()
        .file()
        .set_directory(start)
        .set_title("Choose folder for PA")
        .pick_folder(move |folder| {
            let _ = tx.send(folder);
        });

    let picked = tauri::async_runtime::spawn_blocking(move || rx.recv())
        .await
        .map_err(|e| format!("dialog task: {e}"))?
        .map_err(|_| "folder dialog closed unexpectedly".to_string())?;

    match picked {
        None => Ok(None),
        Some(fp) => {
            let path = fp
                .into_path()
                .map_err(|e| format!("invalid folder path: {e}"))?;
            let target = if path.join("Cargo.toml").exists() || path.join("web").exists() {
                path
            } else {
                path.join("pa")
            };
            Ok(Some(target.display().to_string()))
        }
    }
}

#[tauri::command]
fn enable_tailscale_serve() -> Result<(), String> {
    tailscale::enable_serve(8788)
}

#[tauri::command]
fn git_commit_now() -> Result<bool, String> {
    let cfg = state::load_config().ok_or_else(|| "not installed".to_string())?;
    let dir = PathBuf::from(&cfg.install_dir);
    if !git_ops::status(Some(&dir)).installed {
        return Err("Git is not installed".into());
    }
    if !dir.join(".git").exists() {
        git_ops::init_and_commit(&dir, "PA Host: initialize repository")?;
        return Ok(true);
    }
    git_ops::commit_if_dirty(&dir, "PA Host: manual commit")
}

#[tauri::command]
fn open_git_install() -> Result<String, String> {
    git_ops::open_install_page()
}

#[tauri::command]
fn save_agent_choice(agent_id: String) -> Result<(), String> {
    if let Some(mut cfg) = state::load_config() {
        cfg.agent_id = agent_id.trim().to_string();
        state::save_config(&cfg)?;
    } else {
        let mut cfg = HostConfig::new("", agent_id.trim());
        cfg.onboarding_complete = false;
        state::save_config(&cfg)?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            get_snapshot,
            list_agents,
            probe_tailscale,
            ensure_tailscale,
            tailscale_login,
            probe_voice_model,
            ensure_voice_model,
            cursor_auth_status,
            cursor_sign_in,
            cursor_auth_login_cancel,
            git_status,
            install_pa_core,
            finish_onboarding,
            complete_onboarding,
            restart_service,
            uninstall_pa,
            open_pa_url,
            open_external,
            open_install_dir,
            pick_install_directory,
            enable_tailscale_serve,
            set_voice_enabled,
            git_commit_now,
            open_git_install,
            storage::storage_stats,
            save_agent_choice,
            mark_setup_complete,
        ])
        .setup(|app| {
            let show_i = MenuItem::with_id(app, "show", "Open PA Host", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("PA Host")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            let _ = tray.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Keep running in the menu bar / tray; user can reopen from there.
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running PA Host");
}
