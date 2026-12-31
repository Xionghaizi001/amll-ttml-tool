use std::{
    collections::HashSet,
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use super::{
    engine::ResolvedModelFiles,
    error::{ModelError, ModelErrorCode},
    fs_utils::{
        copy_dir_recursive_safe, ensure_regular_file, io_model_error, now_ms,
        read_asset_under_root, resolve_asset_under_root, write_json_atomic,
    },
    metadata::{ModelCapability, ModelFormat, ModelImportMode, ModelRecord, ModelStatus},
    onnx_probe,
    probe::{ProbedModel, probe_model_path, select_tokenizer_asset},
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
    load_error: Option<ModelError>,
}

fn invalid_registry(message: &str) -> ModelError {
    ModelError::new(ModelErrorCode::InvalidModel, message)
}

fn check_storage_dir(path: &Path) -> Result<(), ModelError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(io_model_error(
            ModelErrorCode::InvalidModel, "cannot inspect model storage", &error,
        )),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(invalid_registry("unexpected reparse point in model storage"));
        }
    }
    if !meta.is_dir() || meta.is_symlink() {
        return Err(invalid_registry("invalid model storage directory"));
    }
    Ok(())
}

fn validate_id(id: &str) -> Result<(), ModelError> {
    if !uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id) {
        return Err(invalid_registry("invalid model ID"));
    }
    Ok(())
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
    #[must_use]
    pub const fn unavailable(error: ModelError) -> Self {
        Self {
            base_dir: PathBuf::new(),
            registry_path: PathBuf::new(),
            entries: Vec::new(),
            load_error: Some(error),
        }
    }

    /// # Errors
    /// Returns the original startup error when model storage is disabled.
    pub fn ensure_available(&self) -> Result<(), ModelError> {
        self.load_error.as_ref().map_or(Ok(()), |error| Err(error.clone()))
    }

    /// Loads `registry.json` under `base_dir`, or initializes an empty registry.
    ///
    /// # Errors
    /// Returns `ModelError` if an existing registry file cannot be read or parsed.
    pub fn load_or_init(base_dir: PathBuf) -> Result<Self, ModelError> {
        let registry_path = base_dir.join(REGISTRY_FILE_NAME);
        check_storage_dir(&base_dir)?;
        let exists = match ensure_regular_file(&registry_path) {
            Ok(_) => true,
            Err(error) if error.code == ModelErrorCode::FileMissing => false,
            Err(error) => return Err(error),
        };
        let entries = if exists {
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
            if parsed.version != REGISTRY_SCHEMA_VERSION {
                return Err(invalid_registry("unsupported model registry version"));
            }
            parsed.entries
        } else {
            Vec::new()
        };

        let mut registry = Self {
            base_dir,
            registry_path,
            entries,
            load_error: None,
        };
        let mut ids = HashSet::new();
        for entry in &registry.entries {
            validate_id(&entry.record.model_id)?;
            if !ids.insert(&entry.record.model_id) {
                return Err(invalid_registry("duplicate model ID"));
            }
            if entry.record.import_mode == ModelImportMode::Managed {
                registry.validate_managed_entry(entry)?;
            }
        }
        // Earlier registries stored empty signatures. Backfill once after validation,
        // keeping list operations cheap and avoiding a write just for opening the app.
        for entry in &mut registry.entries {
            if let Some(summary) = &mut entry.record.onnx
                && summary.inputs.is_empty()
                && summary.outputs.is_empty()
                && let Some((inputs, outputs)) = onnx_probe::signature(&entry.entry_path)
            {
                summary.inputs = inputs;
                summary.outputs = outputs;
            }
        }
        Ok(registry)
    }

    fn persist(&self) -> Result<(), ModelError> {
        self.ensure_available()?;
        check_storage_dir(&self.base_dir)?;
        let file = RegistryFile {
            version: REGISTRY_SCHEMA_VERSION,
            entries: self.entries.clone(),
        };
        write_json_atomic(&self.registry_path, &file)
    }

    fn blob_dir(&self, model_id: &str) -> Result<PathBuf, ModelError> {
        validate_id(model_id)?;
        check_storage_dir(&self.base_dir)?;
        let blobs = self.base_dir.join(BLOBS_DIR_NAME);
        check_storage_dir(&blobs)?;
        let dir = blobs.join(model_id);
        check_storage_dir(&dir)?;
        Ok(dir)
    }

    fn validate_managed_entry(&self, entry: &StoredModelEntry) -> Result<(), ModelError> {
        let dir = self.blob_dir(&entry.record.model_id)?;
        let base = self.base_dir.canonicalize().map_err(|error| {
            io_model_error(ModelErrorCode::InvalidModel, "cannot resolve model storage", &error)
        })?;
        let expected = base.join(BLOBS_DIR_NAME).join(&entry.record.model_id);
        match dir.canonicalize() {
            Ok(actual) if actual == expected => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            _ => return Err(invalid_registry("cannot verify managed model directory")),
        }
        if entry.root_dir != expected
            || !entry.entry_path.strip_prefix(&expected).is_ok_and(|rel| {
                rel.file_name().is_some() && rel.components().all(|c| matches!(c, Component::Normal(_)))
            })
        {
            return Err(invalid_registry("managed model outside its storage directory"));
        }
        Ok(())
    }

    fn remove_blob(&self, model_id: &str) -> Result<(), ModelError> {
        let dir = self.blob_dir(model_id)?;
        match fs::remove_dir_all(dir) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(io_model_error(
                ModelErrorCode::InvalidModel, "failed to clean up managed model", &error,
            )),
        }
    }

    fn rollback_import(&self, model_id: &str, mut error: ModelError) -> ModelError {
        if let Err(cleanup) = self.remove_blob(model_id) {
            error.message.push_str("; ");
            error.message.push_str(&cleanup.message);
        }
        error
    }

    fn find_entry(&self, model_id: &str) -> Result<&StoredModelEntry, ModelError> {
        self.ensure_available()?;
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
        let tokenizer_path = if entry.record.format == ModelFormat::Onnx
            && let Some(asset) = select_tokenizer_asset(&entry.record.assets)
        {
            match resolve_asset_under_root(&entry.root_dir, asset) {
                Ok(path) => Some(path),
                // Tensor-only sessions can still run without the optional tokenizer.
                Err(error) if error.code == ModelErrorCode::FileMissing => None,
                Err(error) => return Err(error),
            }
        } else {
            None
        };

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
        self.ensure_available()?;
        let probed = probe_model_path(source_path)?;
        let model_id = uuid::Uuid::new_v4().to_string();
        let name = normalize_name(name_override, &probed.default_name)?;
        let tags = normalize_tags(tags)?;

        let managed_dir = (import_mode == ModelImportMode::Managed)
            .then(|| self.blob_dir(&model_id)).transpose()?;
        let final_probed = match &managed_dir {
            Some(dest) => match copy_managed_model(&probed, dest) {
                Ok(copied) => copied,
                Err(error) => return Err(self.rollback_import(&model_id, error)),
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
            if managed_dir.is_some() {
                return Err(self.rollback_import(&record.model_id, error));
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
        self.ensure_available()?;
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

        let mut updated = self.entries[index].record.clone();
        if let Some(raw_name) = patch.name {
            updated.name = normalize_name(Some(raw_name), &updated.name)?;
        }
        if let Some(raw_tags) = patch.tags {
            updated.tags = normalize_tags(Some(raw_tags))?;
        }
        updated.updated_at_ms = now_ms();
        let previous = std::mem::replace(&mut self.entries[index].record, updated);

        if let Err(error) = self.persist() {
            self.entries[index].record = previous;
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
        self.ensure_available()?;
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
        self.ensure_available()?;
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

        let managed = self.entries[index].record.import_mode == ModelImportMode::Managed;
        if managed {
            self.validate_managed_entry(&self.entries[index])?;
        }
        let removed = self.entries.remove(index);
        if let Err(error) = self.persist() {
            self.entries.insert(index, removed);
            return Err(error);
        }

        if managed && let Err(error) = self.remove_blob(model_id) {
            // Keep a retryable record even if only part of the directory was deleted.
            self.entries.insert(index, removed);
            self.persist()?;
            return Err(error);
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
