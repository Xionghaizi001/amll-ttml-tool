use std::{
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use super::{
    engine::ResolvedModelFiles,
    error::{ModelError, ModelErrorCode},
    fs_utils::{
        copy_dir_recursive_safe, ensure_regular_file, io_model_error, now_ms,
        read_asset_under_root, write_json_atomic,
    },
    metadata::{ModelCapability, ModelFormat, ModelImportMode, ModelRecord, ModelStatus},
    probe::{ProbedModel, probe_model_path},
};

const REGISTRY_SCHEMA_VERSION: u32 = 1;
const REGISTRY_FILE_NAME: &str = "registry.json";
const BLOBS_DIR_NAME: &str = "blobs";
const MAX_TAGS_PER_MODEL: usize = 32;
const MAX_TAG_LENGTH: usize = 64;
const MAX_NAME_LENGTH: usize = 128;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelListFilter {
    pub format: Option<ModelFormat>,
    pub capability: Option<ModelCapability>,
    pub tag: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelMetaPatch {
    pub name: Option<String>,
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredModelEntry {
    record: ModelRecord,
    entry_path: PathBuf,
    root_dir: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegistryFile {
    version: u32,
    entries: Vec<StoredModelEntry>,
}

impl Default for RegistryFile {
    fn default() -> Self {
        Self {
            version: REGISTRY_SCHEMA_VERSION,
            entries: Vec::new(),
        }
    }
}

pub struct ModelRegistry {
    base_dir: PathBuf,
    registry_path: PathBuf,
    entries: Vec<StoredModelEntry>,
}

fn normalize_name(raw: Option<String>, fallback: &str) -> Result<String, ModelError> {
    let name = raw
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| fallback.to_owned());
    if name.chars().count() > MAX_NAME_LENGTH {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!("model name exceeds {MAX_NAME_LENGTH} characters"),
        ));
    }
    Ok(name)
}

fn normalize_tags(raw: Option<Vec<String>>) -> Result<Vec<String>, ModelError> {
    let Some(tags) = raw else {
        return Ok(Vec::new());
    };
    let mut normalized = Vec::new();
    for tag in tags {
        let trimmed = tag.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_TAG_LENGTH {
            return Err(ModelError::new(
                ModelErrorCode::InvalidInput,
                format!("model tag exceeds {MAX_TAG_LENGTH} characters"),
            ));
        }
        let lower = trimmed.to_ascii_lowercase();
        if !normalized.contains(&lower) {
            normalized.push(lower);
        }
        if normalized.len() > MAX_TAGS_PER_MODEL {
            return Err(ModelError::new(
                ModelErrorCode::InvalidInput,
                format!("model tag count exceeds limit {MAX_TAGS_PER_MODEL}"),
            ));
        }
    }
    Ok(normalized)
}

fn live_record(entry: &StoredModelEntry) -> ModelRecord {
    let mut record = entry.record.clone();
    if ensure_regular_file(&entry.entry_path).is_err() {
        record.status = ModelStatus::Missing;
    }
    record
}

fn copy_managed_model(
    source_probed: &ProbedModel,
    destination_dir: &Path,
) -> Result<ProbedModel, ModelError> {
    if source_probed.is_directory {
        copy_dir_recursive_safe(&source_probed.root_dir, destination_dir)?;
        return probe_model_path(destination_dir);
    }

    fs::create_dir_all(destination_dir).map_err(|error| {
        io_model_error(
            ModelErrorCode::InvalidModel,
            "failed to create managed model directory",
            &error,
        )
    })?;
    let file_name = source_probed.entry_path.file_name().ok_or_else(|| {
        ModelError::new(ModelErrorCode::InvalidModel, "invalid source model file name")
    })?;
    let target_file = destination_dir.join(file_name);
    fs::copy(&source_probed.entry_path, &target_file).map_err(|error| {
        io_model_error(
            ModelErrorCode::InvalidModel,
            "failed to copy model file",
            &error,
        )
    })?;

    // Copy sibling ONNX external weight file if present.
    if source_probed.format == ModelFormat::Onnx
        && let Some(name_str) = file_name.to_str()
    {
        for suffix in ["_data", ".data"] {
            let sibling_name = format!("{name_str}{suffix}");
            let sibling_src = source_probed.root_dir.join(&sibling_name);
            if ensure_regular_file(&sibling_src).is_ok() {
                let sibling_dst = destination_dir.join(&sibling_name);
                fs::copy(&sibling_src, &sibling_dst).map_err(|error| {
                    io_model_error(
                        ModelErrorCode::InvalidModel,
                        "failed to copy external ONNX weight data",
                        &error,
                    )
                })?;
            }
        }
    }

    probe_model_path(&target_file)
}

impl ModelRegistry {
    /// Loads `registry.json` under `base_dir`, or initializes an empty registry.
    ///
    /// # Errors
    /// Returns `ModelError` if an existing registry file cannot be read or parsed.
    pub fn load_or_init(base_dir: PathBuf) -> Result<Self, ModelError> {
        let registry_path = base_dir.join(REGISTRY_FILE_NAME);
        let entries = if registry_path.exists() {
            let bytes = fs::read(&registry_path).map_err(|error| {
                io_model_error(
                    ModelErrorCode::InvalidModel,
                    "failed to read model registry",
                    &error,
                )
            })?;
            let parsed: RegistryFile = serde_json::from_slice(&bytes).map_err(|error| {
                ModelError::new(
                    ModelErrorCode::InvalidModel,
                    format!("corrupted model registry: {error}"),
                )
            })?;
            parsed.entries
        } else {
            Vec::new()
        };

        Ok(Self {
            base_dir,
            registry_path,
            entries,
        })
    }

    fn persist(&self) -> Result<(), ModelError> {
        let file = RegistryFile {
            version: REGISTRY_SCHEMA_VERSION,
            entries: self.entries.clone(),
        };
        write_json_atomic(&self.registry_path, &file)
    }

    fn blob_dir(&self, model_id: &str) -> PathBuf {
        self.base_dir.join(BLOBS_DIR_NAME).join(model_id)
    }

    fn find_entry(&self, model_id: &str) -> Result<&StoredModelEntry, ModelError> {
        self.entries
            .iter()
            .find(|entry| entry.record.model_id == model_id)
            .ok_or_else(|| {
                ModelError::new(
                    ModelErrorCode::ModelNotFound,
                    format!("model not found: {model_id}"),
                )
            })
    }

    #[must_use]
    pub fn list(&self, filter: Option<&ModelListFilter>) -> Vec<ModelRecord> {
        let tag_filter = filter
            .and_then(|item| item.tag.as_deref())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_ascii_lowercase);

        self.entries
            .iter()
            .map(live_record)
            .filter(|record| {
                if let Some(format) = filter.and_then(|item| item.format)
                    && record.format != format
                {
                    return false;
                }
                if let Some(capability) = filter.and_then(|item| item.capability)
                    && !record.capabilities.contains(&capability)
                {
                    return false;
                }
                if let Some(tag) = tag_filter.as_deref()
                    && !record.tags.iter().any(|candidate| candidate == tag)
                {
                    return false;
                }
                true
            })
            .collect()
    }

    /// Returns the public record of a single model (never exposing host paths).
    ///
    /// # Errors
    /// Returns `ModelNotFound` if `model_id` is absent.
    pub fn get(&self, model_id: &str) -> Result<ModelRecord, ModelError> {
        Ok(live_record(self.find_entry(model_id)?))
    }

    /// Resolves verified internal filesystem paths for Rust inference backends.
    ///
    /// # Errors
    /// Returns `ModelNotFound` or `FileMissing` if the model or its entry file is unavailable.
    pub fn resolve_files(&self, model_id: &str) -> Result<ResolvedModelFiles, ModelError> {
        let entry = self.find_entry(model_id)?;
        ensure_regular_file(&entry.entry_path)?;
        let tokenizer_path = entry
            .record
            .assets
            .iter()
            .find(|asset| asset.eq_ignore_ascii_case("tokenizer.json"))
            .map(|asset| entry.root_dir.join(asset))
            .filter(|path| ensure_regular_file(path).is_ok());

        Ok(ResolvedModelFiles {
            entry_path: entry.entry_path.clone(),
            root_dir: entry.root_dir.clone(),
            tokenizer_path,
        })
    }

    /// Imports a local model file or directory into the registry.
    ///
    /// # Errors
    /// Returns `ModelError` on probe failure, copy failure, invalid metadata, or persistence failure.
    pub fn import_path(
        &mut self,
        source_path: &Path,
        import_mode: ModelImportMode,
        name_override: Option<String>,
        tags: Option<Vec<String>>,
    ) -> Result<ModelRecord, ModelError> {
        let probed = probe_model_path(source_path)?;
        let model_id = uuid::Uuid::new_v4().to_string();
        let name = normalize_name(name_override, &probed.default_name)?;
        let tags = normalize_tags(tags)?;

        let managed_dir = (import_mode == ModelImportMode::Managed).then(|| self.blob_dir(&model_id));
        let final_probed = match &managed_dir {
            Some(dest) => match copy_managed_model(&probed, dest) {
                Ok(copied) => copied,
                Err(error) => {
                    let _ = fs::remove_dir_all(dest);
                    return Err(error);
                }
            },
            None => probed,
        };

        let timestamp = now_ms();
        let record = ModelRecord {
            model_id,
            name,
            format: final_probed.format,
            capabilities: final_probed.capabilities,
            tags,
            import_mode,
            is_directory: final_probed.is_directory,
            total_bytes: final_probed.total_bytes,
            status: ModelStatus::Ready,
            created_at_ms: timestamp,
            updated_at_ms: timestamp,
            assets: final_probed.assets,
            onnx: final_probed.onnx,
            gguf: final_probed.gguf,
        };

        self.entries.push(StoredModelEntry {
            record: record.clone(),
            entry_path: final_probed.entry_path,
            root_dir: final_probed.root_dir,
        });

        if let Err(error) = self.persist() {
            self.entries.pop();
            if let Some(dest) = managed_dir {
                let _ = fs::remove_dir_all(dest);
            }
            return Err(error);
        }

        Ok(record)
    }

    /// Updates mutable display metadata (`name` and/or `tags`) for a registered model.
    ///
    /// # Errors
    /// Returns `ModelError` if the model does not exist, metadata is invalid, or save fails.
    pub fn update_meta(
        &mut self,
        model_id: &str,
        patch: ModelMetaPatch,
    ) -> Result<ModelRecord, ModelError> {
        let index = self
            .entries
            .iter()
            .position(|entry| entry.record.model_id == model_id)
            .ok_or_else(|| {
                ModelError::new(
                    ModelErrorCode::ModelNotFound,
                    format!("model not found: {model_id}"),
                )
            })?;

        let previous = self.entries[index].clone();
        if let Some(raw_name) = patch.name {
            self.entries[index].record.name =
                normalize_name(Some(raw_name), &previous.record.name)?;
        }
        if let Some(raw_tags) = patch.tags {
            self.entries[index].record.tags = normalize_tags(Some(raw_tags))?;
        }
        self.entries[index].record.updated_at_ms = now_ms();

        if let Err(error) = self.persist() {
            self.entries[index] = previous;
            return Err(error);
        }

        Ok(live_record(&self.entries[index]))
    }

    /// Relinks a reference-mode model to a new local path of matching format and kind.
    ///
    /// # Errors
    /// Returns `ModelError` if the model is managed, missing, or the new path does not match.
    pub fn relink(
        &mut self,
        model_id: &str,
        new_source_path: &Path,
    ) -> Result<ModelRecord, ModelError> {
        let index = self
            .entries
            .iter()
            .position(|entry| entry.record.model_id == model_id)
            .ok_or_else(|| {
                ModelError::new(
                    ModelErrorCode::ModelNotFound,
                    format!("model not found: {model_id}"),
                )
            })?;

        if self.entries[index].record.import_mode != ModelImportMode::Reference {
            return Err(ModelError::new(
                ModelErrorCode::InvalidInput,
                "managed models cannot be relinked",
            ));
        }

        let probed = probe_model_path(new_source_path)?;
        if probed.format != self.entries[index].record.format {
            return Err(ModelError::new(
                ModelErrorCode::InvalidModel,
                "relinked model format does not match existing record",
            ));
        }

        let previous = self.entries[index].clone();
        let entry = &mut self.entries[index];
        entry.entry_path = probed.entry_path;
        entry.root_dir = probed.root_dir;
        entry.record.is_directory = probed.is_directory;
        entry.record.total_bytes = probed.total_bytes;
        entry.record.capabilities = probed.capabilities;
        entry.record.assets = probed.assets;
        entry.record.onnx = probed.onnx;
        entry.record.gguf = probed.gguf;
        entry.record.status = ModelStatus::Ready;
        entry.record.updated_at_ms = now_ms();

        if let Err(error) = self.persist() {
            self.entries[index] = previous;
            return Err(error);
        }

        Ok(live_record(&self.entries[index]))
    }

    /// Removes a model from the registry. Deletes managed copies; never deletes external references.
    ///
    /// # Errors
    /// Returns `ModelError` if the model does not exist or registry persistence fails.
    pub fn remove(&mut self, model_id: &str) -> Result<(), ModelError> {
        let index = self
            .entries
            .iter()
            .position(|entry| entry.record.model_id == model_id)
            .ok_or_else(|| {
                ModelError::new(
                    ModelErrorCode::ModelNotFound,
                    format!("model not found: {model_id}"),
                )
            })?;

        let removed = self.entries.remove(index);
        if let Err(error) = self.persist() {
            self.entries.insert(index, removed);
            return Err(error);
        }

        if removed.record.import_mode == ModelImportMode::Managed {
            let blob_dir = self.blob_dir(&removed.record.model_id);
            if blob_dir.exists() {
                let _ = fs::remove_dir_all(blob_dir);
            }
        }
        Ok(())
    }

    /// Reads a whitelisted companion text asset (e.g. `config.json`, `tokenizer.json`) for a model.
    ///
    /// # Errors
    /// Returns `ModelError` if the model is missing, not a directory, or the asset path is unsafe.
    pub fn read_asset_text(
        &self,
        model_id: &str,
        relative_path: &str,
    ) -> Result<String, ModelError> {
        let entry = self.find_entry(model_id)?;
        if !entry.record.is_directory {
            return Err(ModelError::new(
                ModelErrorCode::InvalidInput,
                "single-file models do not expose companion assets",
            ));
        }
        read_asset_under_root(&entry.root_dir, relative_path)
    }
}
