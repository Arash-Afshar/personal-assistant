//! Detect / ensure the local Parakeet STT model (same stack as t3code).

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

pub const MODEL_NAME: &str = "parakeet-unified-en-0.6b-Q8_0.gguf";
pub const MODEL_DOWNLOAD_URL: &str = concat!(
    "https://huggingface.co/handy-computer/parakeet-unified-en-0.6b-gguf/",
    "resolve/main/parakeet-unified-en-0.6b-Q8_0.gguf"
);
/// Approximate download size shown in the UI (~730 MB).
pub const MODEL_SIZE_HINT: &str = "~730 MB";
/// Pinned LFS SHA-256 from the HF repo metadata (api/models/<repo>/tree/main).
pub const MODEL_SHA256: &str =
    "4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795";
pub const MODEL_SIZE: u64 = 731_357_568;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelStatus {
    pub ready: bool,
    pub model_path: Option<String>,
    pub model_name: String,
    pub size_hint: String,
    pub download_url: String,
    /// True when a copyable source (e.g. t3code) is already on disk.
    pub local_source: Option<String>,
    pub node_ok: bool,
    pub ffmpeg_ok: bool,
    pub stt_package_ok: bool,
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

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}

pub fn models_dir() -> PathBuf {
    home().join(".local/state/pa/models")
}

pub fn model_path() -> PathBuf {
    models_dir().join(MODEL_NAME)
}

/// Places we can copy the GGUF from without downloading.
fn local_source_candidates() -> Vec<PathBuf> {
    let h = home();
    vec![
        h.join(".t3/userdata/speech/models").join(MODEL_NAME),
        h.join(".local/share/t3code/speech/models").join(MODEL_NAME),
        // Superwhisper / Handy sometimes share the same HF weights under other trees.
        h.join(".cache/huggingface/hub")
            .join("models--handy-computer--parakeet-unified-en-0.6b-gguf")
            .join("snapshots"),
    ]
}

fn find_local_source() -> Option<PathBuf> {
    for c in local_source_candidates() {
        if c.is_file() {
            return Some(c);
        }
        if c.is_dir() {
            // Hugging Face snapshot dir — look for the gguf inside.
            if let Ok(entries) = fs::read_dir(&c) {
                for ent in entries.flatten() {
                    let p = ent.path();
                    if p.is_dir() {
                        let candidate = p.join(MODEL_NAME);
                        if candidate.is_file() {
                            return Some(candidate);
                        }
                    } else if p.file_name().and_then(|n| n.to_str()) == Some(MODEL_NAME) {
                        return Some(p);
                    }
                }
            }
        }
    }
    None
}

fn resolve_node() -> Option<PathBuf> {
    if let Some(p) = which("node") {
        return Some(p);
    }
    let h = home();
    for c in [
        h.join(".local/share/mise/installs/node/latest/bin/node"),
        h.join(".local/node/bin/node"),
        PathBuf::from("/usr/local/bin/node"),
        PathBuf::from("/opt/homebrew/bin/node"),
    ] {
        if c.is_file() {
            return Some(c);
        }
    }
    None
}

fn voice_stt_dir(install_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = install_dir {
        let p = dir.join("voice-stt");
        if p.join("cli.mjs").is_file() || p.join("package.json").is_file() {
            return Some(p);
        }
    }
    let fallback = home().join("repos/pa-core/voice-stt");
    if fallback.join("package.json").is_file() {
        Some(fallback)
    } else {
        None
    }
}

fn stt_package_ok(stt: &Path) -> bool {
    stt.join("node_modules/transcribe-cpp/package.json").is_file()
}

/// Lightweight placeholder for dashboard snapshot polls (use `probe` / `ensure_*` when needed).
pub fn idle_for_snapshot() -> VoiceModelStatus {
    VoiceModelStatus {
        ready: false,
        model_path: None,
        model_name: MODEL_NAME.into(),
        size_hint: MODEL_SIZE_HINT.into(),
        download_url: MODEL_DOWNLOAD_URL.into(),
        local_source: None,
        node_ok: false,
        ffmpeg_ok: false,
        stt_package_ok: false,
    }
}

pub fn probe(install_dir: Option<&Path>) -> VoiceModelStatus {
    let dest = model_path();
    let ready = dest.is_file();
    let local = find_local_source();
    let node = resolve_node();
    let ffmpeg = which("ffmpeg");
    let stt = voice_stt_dir(install_dir);
    let stt_ok = stt.as_ref().map(|p| stt_package_ok(p)).unwrap_or(false);

    VoiceModelStatus {
        ready: ready && node.is_some() && ffmpeg.is_some() && stt_ok,
        model_path: ready.then(|| dest.display().to_string()),
        model_name: MODEL_NAME.into(),
        size_hint: MODEL_SIZE_HINT.into(),
        download_url: MODEL_DOWNLOAD_URL.into(),
        local_source: local.map(|p| p.display().to_string()),
        node_ok: node.is_some(),
        ffmpeg_ok: ffmpeg.is_some(),
        stt_package_ok: stt_ok,
    }
}

fn copy_file(src: &Path, dest: &Path) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir models: {e}"))?;
    }
    // Stream copy so we don't hold 730 MB in RAM.
    let mut from = fs::File::open(src).map_err(|e| format!("open source model: {e}"))?;
    let tmp = dest.with_extension("gguf.partial");
    {
        let mut to = fs::File::create(&tmp).map_err(|e| format!("create model: {e}"))?;
        let mut buf = [0u8; 1024 * 256];
        loop {
            let n = from.read(&mut buf).map_err(|e| format!("read model: {e}"))?;
            if n == 0 {
                break;
            }
            to.write_all(&buf[..n])
                .map_err(|e| format!("write model: {e}"))?;
        }
        to.sync_all().ok();
    }
    // Same pinned-hash control as downloads: a local source whose bytes
    // don't match (different quantization, corruption) must not be
    // installed under the expected name.
    if let Err(e) = verify_model_file(&tmp) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("local model source failed verification: {e}"));
    }
    fs::rename(&tmp, dest).map_err(|e| format!("finalize model: {e}"))?;
    Ok(())
}

/// Verify size + pinned SHA-256 of a candidate model file. Caller removes
/// the file on error; this only checks.
fn verify_model_file(path: &Path) -> Result<(), String> {
    let meta = fs::metadata(path).map_err(|e| format!("model file: {e}"))?;
    if meta.len() != MODEL_SIZE {
        return Err(format!(
            "model size {} != expected {} bytes",
            meta.len(),
            MODEL_SIZE
        ));
    }
    let Some(hasher) = ["sha256sum", "shasum"]
        .into_iter()
        .find(|b| which(b).is_some())
    else {
        return Err("no sha256sum/shasum found — refusing unverified model".into());
    };
    let args: Vec<&str> = if hasher == "shasum" {
        vec!["-a", "256", path.to_str().unwrap_or("")]
    } else {
        vec![path.to_str().unwrap_or("")]
    };
    let out = Command::new(hasher)
        .args(&args)
        .output()
        .map_err(|e| format!("hash model: {e}"))?;
    let digest = String::from_utf8_lossy(&out.stdout)
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_string();
    if !out.status.success() || digest != MODEL_SHA256 {
        return Err(format!("SHA-256 mismatch ({digest} != {MODEL_SHA256})"));
    }
    Ok(())
}

fn download_model(dest: &Path) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir models: {e}"))?;
    }
    let tmp = dest.with_extension("gguf.partial");
    let status = Command::new("curl")
        .args([
            "-fL",
            "--retry",
            "3",
            "-o",
            tmp.to_str().unwrap_or("/tmp/pa-model.partial"),
            MODEL_DOWNLOAD_URL,
        ])
        .status()
        .map_err(|e| format!("curl: {e}"))?;
    if !status.success() {
        let _ = fs::remove_file(&tmp);
        return Err(format!(
            "download failed (curl exit {:?}). URL: {MODEL_DOWNLOAD_URL}",
            status.code()
        ));
    }
    if let Err(e) = verify_model_file(&tmp) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("downloaded model failed verification: {e}"));
    }
    fs::rename(&tmp, dest).map_err(|e| format!("finalize model: {e}"))?;
    Ok(())
}

fn npm_install(stt: &Path) -> Result<(), String> {
    let npm = which("npm").ok_or_else(|| "npm not found".to_string())?;
    // Prefer `npm ci` (lockfile-authoritative, fails on drift) and run
    // lifecycle scripts for koffi only — its native prebuild is the one
    // dependency that needs one; everything else installs script-free.
    let install = if stt.join("package-lock.json").is_file() {
        vec!["ci", "--ignore-scripts", "--omit=dev"]
    } else {
        vec!["install", "--ignore-scripts", "--omit=dev"]
    };
    let status = Command::new(&npm)
        .args(&install)
        .current_dir(stt)
        .status()
        .map_err(|e| format!("npm install: {e}"))?;
    if !status.success() {
        return Err(format!("npm install failed in {}", stt.display()));
    }
    let rebuild = Command::new(&npm)
        .args(["rebuild", "koffi"])
        .current_dir(stt)
        .status()
        .map_err(|e| format!("npm rebuild koffi: {e}"))?;
    if !rebuild.success() {
        return Err(format!("npm rebuild koffi failed in {}", stt.display()));
    }
    if !stt_package_ok(stt) {
        return Err("transcribe-cpp did not install correctly".into());
    }
    Ok(())
}

/// Ensure model + voice-stt deps are present. Safe to call repeatedly.
pub fn ensure(install_dir: Option<&Path>) -> Result<VoiceModelStatus, String> {
    let stt = voice_stt_dir(install_dir)
        .ok_or_else(|| "voice-stt package missing from PA install".to_string())?;
    if !stt_package_ok(&stt) {
        npm_install(&stt)?;
    }
    if which("ffmpeg").is_none() {
        return Err("ffmpeg not found (required to convert mic audio)".into());
    }
    if resolve_node().is_none() {
        return Err("Node.js not found (need Node >= 22)".into());
    }

    let dest = model_path();
    if !dest.is_file() {
        if let Some(src) = find_local_source() {
            copy_file(&src, &dest)?;
        } else {
            download_model(&dest)?;
        }
    }

    let status = probe(install_dir);
    if !status.ready {
        return Err("voice model setup incomplete — check Node, ffmpeg, and model file".into());
    }
    Ok(status)
}
