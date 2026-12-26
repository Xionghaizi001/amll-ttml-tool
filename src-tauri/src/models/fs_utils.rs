use std::{
    fs,
    io::{self, Write},
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;

use super::{
    error::{ModelError, ModelErrorCode},
    metadata::{ALLOWED_ASSET_EXTENSIONS, MAX_MODEL_ASSET_BYTES},
};

#[must_use]
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
        })
}

pub fn io_model_error(code: ModelErrorCode, context: &str, error: &io::Error) -> ModelError {
    ModelError::new(code, format!("{context} ({})", error.kind()))
}

/// Ensures `path` exists and is a regular non-symlink file.
///
/// # Errors
/// Returns `FileMissing` if not found, or `InvalidModel` if symlink / non-file.
pub fn ensure_regular_file(path: &Path) -> Result<fs::Metadata, ModelError> {
    let metadata = fs::symlink_metadata(path).map_err(|error| {
        let code = if error.kind() == io::ErrorKind::NotFound {
            ModelErrorCode::FileMissing
        } else {
            ModelErrorCode::InvalidModel
        };
        io_model_error(code, "model file unavailable", &error)
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            "expected a regular non-symlink file",
        ));
    }
    Ok(metadata)
}

/// Ensures `path` exists and is a real non-symlink directory.
///
/// # Errors
/// Returns `FileMissing` if not found, or `InvalidModel` if symlink / non-directory.
pub fn ensure_real_dir(path: &Path) -> Result<fs::Metadata, ModelError> {
    let metadata = fs::symlink_metadata(path).map_err(|error| {
        let code = if error.kind() == io::ErrorKind::NotFound {
            ModelErrorCode::FileMissing
        } else {
            ModelErrorCode::InvalidModel
        };
        io_model_error(code, "model directory unavailable", &error)
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            "expected a regular non-symlink directory",
        ));
    }
    Ok(metadata)
}

#[must_use]
pub fn is_allowed_asset_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            let lower = ext.to_ascii_lowercase();
            ALLOWED_ASSET_EXTENSIONS.contains(&lower.as_str())
        })
}

/// Validates a POSIX relative asset path and forbids traversal or disallowed suffixes.
///
/// # Errors
/// Returns `InvalidInput` if the relative path is unsafe or uses a non-whitelisted extension.
pub fn validate_relative_asset_path(relative: &str) -> Result<PathBuf, ModelError> {
    if relative.is_empty() || relative.contains('\\') || relative.starts_with('/') {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "asset path must be a safe POSIX relative path",
        ));
    }
    let path = Path::new(relative);
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => normalized.push(part),
            _ => {
                return Err(ModelError::new(
                    ModelErrorCode::InvalidInput,
                    "asset path must not contain traversal segments",
                ));
            }
        }
    }
    if normalized.as_os_str().is_empty() || !is_allowed_asset_extension(&normalized) {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "asset extension is not allowed",
        ));
    }
    Ok(normalized)
}

/// The registry stores canonical roots. Reject a root redirected after import.
pub(super) fn resolve_asset_under_root(root_dir: &Path, relative: &str) -> Result<PathBuf, ModelError> {
    let rel_path = validate_relative_asset_path(relative)?;
    let canonical_root = root_dir
        .canonicalize()
        .map_err(|error| io_model_error(ModelErrorCode::FileMissing, "model root unavailable", &error))?;
    if canonical_root != root_dir {
        return Err(ModelError::new(ModelErrorCode::InvalidModel, "model root changed"));
    }

    // Check every intermediate segment for symlinks before opening.
    let mut current = canonical_root.clone();
    for component in rel_path.components() {
        current.push(component);
        let meta = fs::symlink_metadata(&current).map_err(|error| {
            let code = if error.kind() == io::ErrorKind::NotFound {
                ModelErrorCode::FileMissing
            } else {
                ModelErrorCode::InvalidModel
            };
            io_model_error(code, "asset unavailable", &error)
        })?;
        if meta.file_type().is_symlink() {
            return Err(ModelError::new(
                ModelErrorCode::InvalidModel,
                "symlink assets are not allowed",
            ));
        }
    }

    ensure_regular_file(&current)?;
    let canonical_file = current
        .canonicalize()
        .map_err(|error| io_model_error(ModelErrorCode::InvalidModel, "asset resolve failed", &error))?;
    if !canonical_file.starts_with(&canonical_root) {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "asset path escapes model root",
        ));
    }

    Ok(canonical_file)
}

/// Reads a whitelisted text asset under `root_dir`.
///
/// # Errors
/// Returns `ModelError` on invalid path, missing file, symlink escape, or size limit exceeded.
pub fn read_asset_under_root(root_dir: &Path, relative: &str) -> Result<String, ModelError> {
    let canonical_file = resolve_asset_under_root(root_dir, relative)?;
    if ensure_regular_file(&canonical_file)?.len() > MAX_MODEL_ASSET_BYTES as u64 {
        return Err(ModelError::new(
            ModelErrorCode::PayloadTooLarge,
            format!("asset exceeds {MAX_MODEL_ASSET_BYTES} byte limit"),
        ));
    }
    let bytes = fs::read(&canonical_file)
        .map_err(|error| io_model_error(ModelErrorCode::InvalidModel, "asset read failed", &error))?;
    String::from_utf8(bytes)
        .map_err(|_| ModelError::new(ModelErrorCode::InvalidModel, "asset is not valid UTF-8"))
}

/// Recursively copies a model directory into `destination`, rejecting symlinks.
///
/// # Errors
/// Returns `ModelError` on I/O failure or if a symlink is encountered.
pub fn copy_dir_recursive_safe(source: &Path, destination: &Path) -> Result<(), ModelError> {
    ensure_real_dir(source)?;
    fs::create_dir_all(destination).map_err(|error| {
        io_model_error(
            ModelErrorCode::InvalidModel,
            "failed to create managed model directory",
            &error,
        )
    })?;

    for entry in fs::read_dir(source).map_err(|error| {
        io_model_error(ModelErrorCode::InvalidModel, "failed to read model directory", &error)
    })? {
        let entry = entry.map_err(|error| {
            io_model_error(ModelErrorCode::InvalidModel, "failed to read directory entry", &error)
        })?;
        let src_path = entry.path();
        let meta = fs::symlink_metadata(&src_path).map_err(|error| {
            io_model_error(ModelErrorCode::InvalidModel, "failed to stat entry", &error)
        })?;
        if meta.file_type().is_symlink() {
            return Err(ModelError::new(
                ModelErrorCode::InvalidModel,
                "model directory must not contain symlinks",
            ));
        }
        let dst_path = destination.join(entry.file_name());
        if meta.is_dir() {
            copy_dir_recursive_safe(&src_path, &dst_path)?;
        } else if meta.is_file() {
            fs::copy(&src_path, &dst_path).map_err(|error| {
                io_model_error(ModelErrorCode::InvalidModel, "failed to copy model file", &error)
            })?;
        }
    }
    Ok(())
}

/// Atomically writes JSON to `path` via a sibling temporary file + fsync + persist.
///
/// # Errors
/// Returns `ModelError` if serialization or filesystem persistence fails.
pub fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), ModelError> {
    let parent = path.parent().ok_or_else(|| {
        ModelError::new(ModelErrorCode::InvalidModel, "invalid registry path")
    })?;
    fs::create_dir_all(parent).map_err(|error| {
        io_model_error(
            ModelErrorCode::InvalidModel,
            "failed to create registry directory",
            &error,
        )
    })?;

    let payload = serde_json::to_vec_pretty(value).map_err(|error| {
        ModelError::new(
            ModelErrorCode::InvalidModel,
            format!("failed to serialize registry: {error}"),
        )
    })?;

    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|error| {
        io_model_error(
            ModelErrorCode::InvalidModel,
            "failed to create temp registry file",
            &error,
        )
    })?;
    temp.write_all(&payload).map_err(|error| {
        io_model_error(
            ModelErrorCode::InvalidModel,
            "failed to write temp registry file",
            &error,
        )
    })?;
    temp.as_file().sync_all().map_err(|error| {
        io_model_error(
            ModelErrorCode::InvalidModel,
            "failed to sync temp registry file",
            &error,
        )
    })?;
    temp.persist(path).map_err(|error| {
        io_model_error(
            ModelErrorCode::InvalidModel,
            "failed to persist registry file",
            &error.error,
        )
    })?;
    Ok(())
}
