//! Extract bundled PA Core zip into the user-chosen directory.

use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use zip::ZipArchive;

/// Resolve the bundled `pa-core.zip` next to the app / in resources / in repo host/resources.
pub fn resolve_bundle_zip(resource_dir: Option<PathBuf>) -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Some(dir) = resource_dir {
        candidates.push(dir.join("pa-core.zip"));
        candidates.push(dir.join("resources").join("pa-core.zip"));
        // Tauri may flatten or keep relative resource paths.
        candidates.push(dir.join("../resources/pa-core.zip"));
    }

    // Dev: host/resources/pa-core.zip relative to CARGO_MANIFEST_DIR
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    candidates.push(manifest.join("../resources/pa-core.zip"));
    candidates.push(manifest.join("../../host/resources/pa-core.zip"));

    for c in &candidates {
        if let Ok(canon) = c.canonicalize() {
            if canon.is_file() {
                return Ok(canon);
            }
        }
        if c.is_file() {
            return Ok(c.clone());
        }
    }

    Err(format!(
        "bundled pa-core.zip not found. Run `npm run pack-core` first. Looked in: {:?}",
        candidates
    ))
}

pub fn extract_zip(zip_path: &Path, dest: &Path) -> Result<usize, String> {
    fs::create_dir_all(dest).map_err(|e| format!("create install dir: {e}"))?;
    let file = File::open(zip_path).map_err(|e| format!("open zip {}: {e}", zip_path.display()))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("read zip: {e}"))?;
    let mut count = 0usize;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("zip entry {i}: {e}"))?;
        let name = entry
            .enclosed_name()
            .ok_or_else(|| format!("unsafe zip path at index {i}"))?
            .to_path_buf();

        // Zip may contain a top-level `pa-core/` folder — strip it.
        let rel = strip_top_pa_core(&name);
        let out = dest.join(rel);

        if entry.is_dir() || name.to_string_lossy().ends_with('/') {
            fs::create_dir_all(&out).map_err(|e| format!("mkdir {}: {e}", out.display()))?;
            continue;
        }

        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
        let mut outfile =
            File::create(&out).map_err(|e| format!("create {}: {e}", out.display()))?;
        io::copy(&mut entry, &mut outfile).map_err(|e| format!("extract {}: {e}", out.display()))?;

        // Preserve unix modes when present.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Some(mode) = entry.unix_mode() {
                let _ = fs::set_permissions(&out, fs::Permissions::from_mode(mode));
            }
        }
        count += 1;
    }
    Ok(count)
}

fn strip_top_pa_core(path: &Path) -> PathBuf {
    let mut comps = path.components();
    if let Some(std::path::Component::Normal(first)) = comps.next() {
        if first == "pa-core" {
            return comps.collect();
        }
    }
    path.to_path_buf()
}

/// After extract: make scripts executable, ensure expected layout.
pub fn post_extract_fixups(install_dir: &Path) -> Result<(), String> {
    let ensure = install_dir.join("scripts").join("ensure-pa-server.sh");
    if ensure.exists() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&ensure)
                .map_err(|e| e.to_string())?
                .permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&ensure, perms).map_err(|e| e.to_string())?;
        }
    }
    // Sanity: must look like pa-core
    if !install_dir.join("Cargo.toml").exists() || !install_dir.join("web").exists() {
        return Err(
            "extracted tree does not look like PA (missing Cargo.toml or web/)".into(),
        );
    }
    Ok(())
}

