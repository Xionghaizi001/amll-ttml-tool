use std::{
    fs,
    path::{Path, PathBuf},
};

use super::{
    error::{ModelError, ModelErrorCode},
    fs_utils::{
        ensure_real_dir, ensure_regular_file, io_model_error, is_allowed_asset_extension,
    },
    gguf_probe::probe_gguf_header,
    metadata::{GgufModelSummary, ModelCapability, ModelFormat, OnnxModelSummary},
    onnx_probe,
};

const MAX_SCAN_DEPTH: usize = 4;

#[derive(Debug, Clone)]
pub struct ProbedModel {
    pub default_name: String,
    pub format: ModelFormat,
    pub capabilities: Vec<ModelCapability>,
    pub is_directory: bool,
    pub entry_path: PathBuf,
    pub root_dir: PathBuf,
    pub total_bytes: u64,
    pub assets: Vec<String>,
    pub onnx: Option<OnnxModelSummary>,
    pub gguf: Option<GgufModelSummary>,
}

fn detect_file_format(path: &Path) -> Result<ModelFormat, ModelError> {
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("onnx") => Ok(ModelFormat::Onnx),
        Some("gguf") => Ok(ModelFormat::Gguf),
        _ => Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            "unsupported model file extension (expected .onnx or .gguf)",
        )),
    }
}

fn is_embedding_only_arch(arch: Option<&str>) -> bool {
    matches!(
        arch,
        Some("bert" | "nomic-bert" | "jina-bert-v2" | "roberta" | "xlm-roberta")
    )
}

fn infer_gguf_capabilities(summary: &GgufModelSummary) -> Vec<ModelCapability> {
    if is_embedding_only_arch(summary.architecture.as_deref()) {
        vec![ModelCapability::Embedding]
    } else {
        vec![ModelCapability::TextGeneration, ModelCapability::Embedding]
    }
}

fn has_sibling_onnx_external_data(onnx_path: &Path) -> bool {
    let Some(file_name) = onnx_path.file_name().and_then(|value| value.to_str()) else {
        return false;
    };
    let Some(parent) = onnx_path.parent() else {
        return false;
    };
    let candidates = [
        parent.join(format!("{file_name}_data")),
        parent.join(format!("{file_name}.data")),
    ];
    candidates
        .iter()
        .any(|candidate| ensure_regular_file(candidate).is_ok())
}

fn fallback_name(path: &Path, is_directory: bool) -> String {
    let candidate = if is_directory {
        path.file_name()
    } else {
        path.file_stem().or_else(|| path.file_name())
    };
    candidate
        .map(|value| value.to_string_lossy().into_owned())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "Untitled Model".into())
}

/// Probes a single `.onnx` or `.gguf` model file on disk.
///
/// # Errors
/// Returns `ModelError` if the file is missing, invalid, or unsupported.
pub fn probe_model_file(path: &Path) -> Result<ProbedModel, ModelError> {
    let meta = ensure_regular_file(path)?;
    let canonical = path.canonicalize().map_err(|error| {
        io_model_error(ModelErrorCode::InvalidModel, "failed to resolve model path", &error)
    })?;
    let root_dir = canonical
        .parent()
        .ok_or_else(|| ModelError::new(ModelErrorCode::InvalidModel, "invalid model parent dir"))?
        .to_path_buf();
    let format = detect_file_format(&canonical)?;
    let default_name = fallback_name(&canonical, false);

    match format {
        ModelFormat::Onnx => {
            let has_external_data = has_sibling_onnx_external_data(&canonical);
            let (inputs, outputs) = onnx_probe::signature(&canonical).unwrap_or_default();
            Ok(ProbedModel {
                default_name,
                format,
                capabilities: vec![ModelCapability::Tensor],
                is_directory: false,
                entry_path: canonical,
                root_dir,
                total_bytes: meta.len(),
                assets: Vec::new(),
                onnx: Some(OnnxModelSummary {
                    inputs,
                    outputs,
                    has_external_data,
                    has_tokenizer: false,
                }),
                gguf: None,
            })
        }
        ModelFormat::Gguf => {
            let gguf = probe_gguf_header(&canonical)?;
            let capabilities = infer_gguf_capabilities(&gguf);
            Ok(ProbedModel {
                default_name,
                format,
                capabilities,
                is_directory: false,
                entry_path: canonical,
                root_dir,
                total_bytes: meta.len(),
                assets: Vec::new(),
                onnx: None,
                gguf: Some(gguf),
            })
        }
    }
}

struct DirScanResult {
    onnx_files: Vec<PathBuf>,
    gguf_files: Vec<PathBuf>,
    assets: Vec<String>,
    total_bytes: u64,
    has_external_data: bool,
}

/// Keep root-level tokenizers preferred, then choose by depth and POSIX path.
pub(super) fn select_tokenizer_asset(assets: &[String]) -> Option<&str> {
    assets
        .iter()
        .map(String::as_str)
        .filter(|path| path.rsplit('/').next().is_some_and(|name| name.eq_ignore_ascii_case("tokenizer.json")))
        .min_by_key(|path| (path.matches('/').count(), *path))
}

fn scan_model_dir(
    root: &Path,
    current: &Path,
    depth: usize,
    acc: &mut DirScanResult,
) -> Result<(), ModelError> {
    if depth > MAX_SCAN_DEPTH {
        return Ok(());
    }
    for entry in fs::read_dir(current).map_err(|error| {
        io_model_error(ModelErrorCode::InvalidModel, "failed to read model directory", &error)
    })? {
        let entry = entry.map_err(|error| {
            io_model_error(ModelErrorCode::InvalidModel, "failed to read directory entry", &error)
        })?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|error| {
            io_model_error(ModelErrorCode::InvalidModel, "failed to stat entry", &error)
        })?;
        if meta.file_type().is_symlink() {
            return Err(ModelError::new(
                ModelErrorCode::InvalidModel,
                "model directory must not contain symlinks",
            ));
        }
        if meta.is_dir() {
            scan_model_dir(root, &path, depth + 1, acc)?;
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        acc.total_bytes = acc.total_bytes.saturating_add(meta.len());

        let file_name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if file_name.ends_with(".onnx_data") || file_name.ends_with(".onnx.data") {
            acc.has_external_data = true;
        }

        let ext = path
            .extension()
            .and_then(|value| value.to_str())
            .map(str::to_ascii_lowercase);
        match ext.as_deref() {
            Some("onnx") => acc.onnx_files.push(path),
            Some("gguf") => acc.gguf_files.push(path),
            _ if is_allowed_asset_extension(&path) => {
                if let Ok(rel) = path.strip_prefix(root) {
                    let posix = rel
                        .components()
                        .map(|comp| comp.as_os_str().to_string_lossy())
                        .collect::<Vec<_>>()
                        .join("/");
                    acc.assets.push(posix);
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn select_primary_weight(candidates: &mut [PathBuf], preferred_name: &str) -> Option<PathBuf> {
    candidates.sort();
    candidates
        .iter()
        .find(|path| {
            path.file_name()
                .and_then(|value| value.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case(preferred_name))
        })
        .cloned()
        .or_else(|| candidates.first().cloned())
}

/// Probes a model directory containing `.onnx` or `.gguf` weights plus companion assets.
///
/// # Errors
/// Returns `ModelError` if the directory is missing, contains symlinks, or has no supported weights.
pub fn probe_model_dir(dir: &Path) -> Result<ProbedModel, ModelError> {
    ensure_real_dir(dir)?;
    let canonical_root = dir.canonicalize().map_err(|error| {
        io_model_error(
            ModelErrorCode::InvalidModel,
            "failed to resolve model directory",
            &error,
        )
    })?;

    let mut scan = DirScanResult {
        onnx_files: Vec::new(),
        gguf_files: Vec::new(),
        assets: Vec::new(),
        total_bytes: 0,
        has_external_data: false,
    };
    scan_model_dir(&canonical_root, &canonical_root, 0, &mut scan)?;
    scan.assets.sort();
    scan.assets.dedup();

    let default_name = fallback_name(&canonical_root, true);

    if let Some(entry_path) = select_primary_weight(&mut scan.onnx_files, "model.onnx") {
        let (inputs, outputs) = onnx_probe::signature(&entry_path).unwrap_or_default();
        let mut capabilities = vec![ModelCapability::Tensor];
        let has_tokenizer = select_tokenizer_asset(&scan.assets).is_some();
        if has_tokenizer {
            capabilities.push(ModelCapability::Tokenizer);
            capabilities.push(ModelCapability::Embedding);
        }
        return Ok(ProbedModel {
            default_name,
            format: ModelFormat::Onnx,
            capabilities,
            is_directory: true,
            entry_path,
            root_dir: canonical_root,
            total_bytes: scan.total_bytes,
            assets: scan.assets,
            onnx: Some(OnnxModelSummary {
                inputs,
                outputs,
                has_external_data: scan.has_external_data,
                has_tokenizer,
            }),
            gguf: None,
        });
    }

    if let Some(entry_path) = select_primary_weight(&mut scan.gguf_files, "model.gguf") {
        let gguf = probe_gguf_header(&entry_path)?;
        let capabilities = infer_gguf_capabilities(&gguf);
        return Ok(ProbedModel {
            default_name,
            format: ModelFormat::Gguf,
            capabilities,
            is_directory: true,
            entry_path,
            root_dir: canonical_root,
            total_bytes: scan.total_bytes,
            assets: scan.assets,
            onnx: None,
            gguf: Some(gguf),
        });
    }

    Err(ModelError::new(
        ModelErrorCode::InvalidModel,
        "directory does not contain any .onnx or .gguf model files",
    ))
}

/// Probes either a single model file or a model directory automatically.
///
/// # Errors
/// Returns `ModelError` on missing/invalid/unsupported paths.
pub fn probe_model_path(path: &Path) -> Result<ProbedModel, ModelError> {
    let meta = fs::symlink_metadata(path).map_err(|error| {
        let code = if error.kind() == std::io::ErrorKind::NotFound {
            ModelErrorCode::FileMissing
        } else {
            ModelErrorCode::InvalidModel
        };
        io_model_error(code, "model path unavailable", &error)
    })?;
    if meta.file_type().is_symlink() {
        return Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            "symlink model paths are not allowed",
        ));
    }
    if meta.is_dir() {
        probe_model_dir(path)
    } else if meta.is_file() {
        probe_model_file(path)
    } else {
        Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            "expected a regular file or directory",
        ))
    }
}
