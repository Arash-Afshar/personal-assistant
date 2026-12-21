//! Local speech-to-text, in core: pa-server shells out to the bundled
//! `voice-stt` CLI (transcribe-cpp / Parakeet) via `ffmpeg` for format
//! conversion. The CLI + model are opt-in assets — nothing is downloaded
//! at build or boot. Run `scripts/install-voice.sh` (or PA Host's voice
//! setup) to fetch the ~730 MB GGUF model and install the CLI deps.
//! Without them, transcription reports "voice not installed" instead of
//! failing the server.

use crate::error::ApiError;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;
use std::env;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::Mutex;

static VOICE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// Run a child with bounded stdout/stderr capture. `.output()` buffers
/// unboundedly — a crafted audio file can make ffmpeg/CLI spew and OOM
/// the server. Caps are far above any legitimate output (CLI emits one
/// JSON line; ffmpeg with -loglevel error is quiet). On timeout the
/// future is dropped, and `kill_on_drop` takes the child with it.
async fn run_capped(
    mut cmd: Command,
    timeout_secs: u64,
    stdout_cap: usize,
    stderr_cap: usize,
) -> Result<(bool, Option<i32>, Vec<u8>, Vec<u8>), ApiError> {
    use tokio::io::{AsyncRead, AsyncReadExt};
    cmd.stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|_| ApiError::bad_gateway("could not start child process"))?;
    let read_capped = |reader: Option<Box<dyn AsyncRead + Unpin + Send + 'static>>, cap: usize| {
        async move {
            let Some(r) = reader else {
                return Ok(Vec::new());
            };
            let mut buf = Vec::new();
            r.take(cap as u64 + 1)
                .read_to_end(&mut buf)
                .await
                .map_err(|_| ApiError::bad_gateway("could not read child output"))?;
            if buf.len() > cap {
                return Err(ApiError::bad_gateway("child output exceeded limit"));
            }
            Ok(buf)
        }
    };
    let joined = tokio::time::timeout(
        Duration::from_secs(timeout_secs),
        async {
            tokio::join!(
                read_capped(
                    child.stdout.take().map(|r| Box::new(r) as Box<dyn AsyncRead + Unpin + Send>),
                    stdout_cap
                ),
                read_capped(
                    child.stderr.take().map(|r| Box::new(r) as Box<dyn AsyncRead + Unpin + Send>),
                    stderr_cap
                ),
                child.wait()
            )
        },
    )
    .await
    .map_err(|_| ApiError::bad_gateway("child process timed out"))?;
    let (stdout, stderr, status) = joined;
    let status = status.map_err(|_| ApiError::bad_gateway("could not wait for child"))?;
    Ok((status.success(), status.code(), stdout?, stderr?))
}

pub const MODEL_NAME: &str = "parakeet-unified-en-0.6b-Q8_0.gguf";

fn voice_exts() -> HashSet<&'static str> {
    HashSet::from([
        ".wav", ".m4a", ".caf", ".aac", ".mp4", ".mp3", ".ogg", ".webm",
    ])
}

fn home_dir() -> PathBuf {
    env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Model lives under the configured state dir (default
/// `~/.local/state/pa/models/`), overridable with `PA_VOICE_MODEL`.
pub fn model_path(state_dir: &Path) -> PathBuf {
    let env = env::var("PA_VOICE_MODEL").unwrap_or_default();
    let env = env.trim();
    if !env.is_empty() {
        return PathBuf::from(env);
    }
    state_dir.join("models").join(MODEL_NAME)
}

pub fn resolve_node() -> Result<String, ApiError> {
    let env = env::var("PA_NODE").unwrap_or_default();
    let env = env.trim();
    if !env.is_empty() && Path::new(env).is_file() {
        return Ok(env.to_string());
    }
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            let candidate = dir.join("node");
            if candidate.is_file() {
                return Ok(candidate.display().to_string());
            }
        }
    }
    for candidate in [
        home_dir().join(".local/share/mise/installs/node/latest/bin/node"),
        home_dir().join(".local/node/bin/node"),
        PathBuf::from("/usr/local/bin/node"),
        PathBuf::from("/opt/homebrew/bin/node"),
    ] {
        if candidate.is_file() {
            return Ok(candidate.display().to_string());
        }
    }
    Err(ApiError::bad_gateway(
        "node not found (need Node >= 22 for voice-stt)",
    ))
}

/// Locate `voice-stt/cli.mjs`. The checkout root is two levels above this
/// crate (`crates/pa-server` → repo root); `PA_VOICE_STT` / `PA_CORE_ROOT`
/// override for relocated installs.
pub fn resolve_cli() -> Result<PathBuf, ApiError> {
    let env = env::var("PA_VOICE_STT").unwrap_or_default();
    let env = env.trim();
    if !env.is_empty() {
        let p = PathBuf::from(env);
        if p.is_file() {
            return Ok(p);
        }
        let cli = p.join("cli.mjs");
        if cli.is_file() {
            return Ok(cli);
        }
    }
    let mut roots = Vec::new();
    // Installers set PA_REPO_ROOT (systemd/LaunchAgents); PA_CORE_ROOT is
    // the older name kept for manual launches.
    for key in ["PA_CORE_ROOT", "PA_REPO_ROOT"] {
        if let Ok(r) = env::var(key) {
            let t = r.trim();
            if !t.is_empty() {
                roots.push(PathBuf::from(t));
            }
        }
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if let Some(repo) = manifest.ancestors().nth(2) {
        roots.push(repo.to_path_buf());
    }
    roots.push(home_dir().join("repos/pa-core"));
    for root in roots {
        let cli = root.join("voice-stt/cli.mjs");
        if cli.is_file() {
            return Ok(cli);
        }
    }
    Err(ApiError::bad_gateway(
        "voice-stt CLI not found (run scripts/install-voice.sh or set PA_VOICE_STT)",
    ))
}

pub fn has_ffmpeg() -> bool {
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            if dir.join("ffmpeg").is_file() {
                return true;
            }
        }
    }
    false
}

#[derive(Debug, Clone, Serialize)]
pub struct VoiceStatus {
    /// `voice-stt/cli.mjs` found.
    pub cli: bool,
    /// `ffmpeg` on PATH (needed to convert non-WAV uploads).
    pub ffmpeg: bool,
    /// Parakeet GGUF model present.
    pub model: bool,
    /// All assets present — transcription will actually work.
    pub ready: bool,
}

pub fn status(state_dir: &Path) -> VoiceStatus {
    let cli = resolve_cli().is_ok();
    let ffmpeg = has_ffmpeg();
    let model = model_path(state_dir).is_file();
    VoiceStatus {
        cli,
        ffmpeg,
        model,
        ready: cli && ffmpeg && model,
    }
}

async fn local_transcribe(state_dir: &Path, wav: &Path) -> Result<String, ApiError> {
    let model = model_path(state_dir);
    if !model.is_file() {
        return Err(ApiError::bad_gateway(format!(
            "voice model missing at {}. Voice is opt-in: run scripts/install-voice.sh \
             (or enable voice in PA Host) to download it.",
            model.display()
        )));
    }
    let cli = resolve_cli()?;
    let node = resolve_node()?;
    // Whitelist the child's environment: the server process holds secrets
    // (e.g. PA_SIDECAR_TOKEN) that the STT CLI has no business inheriting.
    let mut env_map: Vec<(String, String)> = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP"]
        .into_iter()
        .filter_map(|k| env::var_os(k).map(|v| (k.to_string(), v.to_string_lossy().into_owned())))
        .collect();
    env_map.push(("PA_VOICE_MODEL".to_string(), model.display().to_string()));

    let cwd = cli
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."));

    let cmd = {
        let mut cmd = Command::new(&node);
        cmd.arg(&cli).arg(wav).current_dir(&cwd);
        // Clear first: envs() only overrides, it does not strip inherited
        // secrets (PA_SIDECAR_TOKEN etc.) from the child.
        cmd.env_clear().envs(env_map);
        cmd
    };
    // CLI emits a single JSON line; 1 MiB is generous.
    let (success, code, stdout_bytes, stderr_bytes) =
        run_capped(cmd, 180, 1024 * 1024, 256 * 1024).await?;
    let stdout = String::from_utf8_lossy(&stdout_bytes).trim().to_string();
    let stderr = String::from_utf8_lossy(&stderr_bytes).trim().to_string();

    if !success {
        // Do not echo raw CLI/ffmpeg stderr to the client — it can leak
        // filesystem paths and library internals. Code 2 is the CLI's
        // user-facing "No speech detected"; keep that one, generic otherwise.
        if code == Some(2) {
            if stdout.starts_with('{') {
                if let Ok(body) = serde_json::from_str::<Value>(&stdout) {
                    if let Some(detail) = body.get("error").and_then(|v| v.as_str()) {
                        if detail.contains("speech") {
                            return Err(ApiError::bad(detail.to_string()));
                        }
                    }
                }
            }
            return Err(ApiError::bad("No speech detected"));
        }
        let _ = (stdout, stderr);
        return Err(ApiError::bad_gateway("transcription failed"));
    }

    let body: Value = serde_json::from_str(if stdout.is_empty() { "{}" } else { &stdout })
        .map_err(|_| ApiError::bad_gateway("voice-stt returned invalid JSON"))?;
    if !body.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        // Generic: CLI error strings can embed paths (model, audio) and
        // ffmpeg probe detail. Same policy as the failure path above.
        return Err(ApiError::bad_gateway("transcription failed"));
    }
    let text = body
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return Err(ApiError::bad("No speech detected"));
    }
    Ok(text)
}

async fn audio_to_wav(source: &Path) -> Result<PathBuf, ApiError> {
    let ext = source
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    if ext == "wav" {
        return Ok(source.to_path_buf());
    }
    let wav = source.with_extension("wav");
    let cmd = {
        let mut cmd = Command::new("ffmpeg");
        cmd.args(["-loglevel", "error", "-y", "-i"])
            .arg(source)
            .args(["-ac", "1", "-ar", "16000"])
            .arg(&wav);
        cmd
    };
    let (success, _code, _stdout, _stderr) =
        run_capped(cmd, 60, 64 * 1024, 256 * 1024).await?;
    if !success || !wav.is_file() {
        // Generic message: ffmpeg stderr can leak paths / probe details.
        return Err(ApiError::bad_gateway("could not convert audio"));
    }
    Ok(wav)
}

pub async fn transcribe_audio(
    state_dir: &Path,
    audio: &[u8],
    fmt: &str,
) -> Result<String, ApiError> {
    let mut ext = format!(
        ".{}",
        fmt.trim().trim_start_matches('.').to_lowercase()
    );
    if ext == "." {
        ext = ".m4a".to_string();
    }
    if !voice_exts().contains(ext.as_str()) {
        return Err(ApiError::bad(format!("unsupported audio format: {ext}")));
    }
    if audio.is_empty() {
        return Err(ApiError::bad("audio is empty"));
    }
    if audio.len() > 110_000_000 {
        return Err(ApiError::payload_too_large("audio is too large"));
    }

    let dir = std::env::temp_dir().join(format!(
        "pa-voice-{}",
        uuid::Uuid::new_v4().simple()
    ));
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|_| ApiError::bad_gateway("could not create a temporary directory"))?;
    // Voice audio is sensitive: keep the staging dir/file owner-only.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tokio::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).await;
    }
    let raw = dir.join(format!("clip{ext}"));
    // Serialize the whole ffmpeg + STT pipeline (not just the model run)
    // so a paired device cannot fan out unbounded CPU-heavy children.
    let _guard = VOICE_LOCK.lock().await;
    let result = async {
        #[cfg(unix)]
        {
            use tokio::io::AsyncWriteExt;
            let mut f = tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&raw)
                .await
                .map_err(|_| ApiError::bad_gateway("could not stage audio"))?;
            f.write_all(audio)
                .await
                .map_err(|_| ApiError::bad_gateway("could not stage audio"))?;
            f.sync_all()
                .await
                .map_err(|_| ApiError::bad_gateway("could not stage audio"))?;
        }
        #[cfg(not(unix))]
        tokio::fs::write(&raw, audio)
            .await
            .map_err(|_| ApiError::bad_gateway("could not stage audio"))?;
        let wav = audio_to_wav(&raw).await?;
        local_transcribe(state_dir, &wav).await
    }
    .await;
    drop(_guard);
    let _ = tokio::fs::remove_dir_all(&dir).await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_path_defaults_under_state_dir() {
        let p = model_path(Path::new("/tmp/pa-state"));
        assert_eq!(
            p,
            PathBuf::from("/tmp/pa-state/models/parakeet-unified-en-0.6b-Q8_0.gguf")
        );
    }

    #[test]
    fn status_not_ready_when_model_absent() {
        let st = status(Path::new("/tmp/pa-state-does-not-exist-xyz"));
        assert!(!st.model);
        assert!(!st.ready);
    }
}
