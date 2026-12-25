use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};

use serde::Deserialize;
use tauri::{State, WebviewWindow, async_runtime::spawn_blocking};
use tauri_plugin_dialog::DialogExt;

use super::{
    error::{ModelError, ModelErrorCode},
    metadata::{ModelImportMode, ModelRecord},
    registry::{ModelListFilter, ModelMetaPatch, ModelRegistry},
};

pub struct ModelRegistryState(pub Arc<Mutex<ModelRegistry>>);

impl ModelRegistryState {
    /// Initializes the registry under `base_dir`.
    ///
    /// # Errors
    /// Returns `ModelError` if loading an existing registry fails.
    pub fn load_or_init(base_dir: PathBuf) -> Result<Self, ModelError> {
        Ok(Self(Arc::new(Mutex::new(ModelRegistry::load_or_init(
            base_dir,
        )?))))
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportModelOptions {
    pub import_mode: Option<ModelImportMode>,
    pub name: Option<String>,
    pub tags: Option<Vec<String>>,
}

fn lock_registry(
    registry: &Mutex<ModelRegistry>,
) -> Result<std::sync::MutexGuard<'_, ModelRegistry>, ModelError> {
    registry.lock().map_err(|_| {
        ModelError::new(
            ModelErrorCode::InferenceFailed,
            "model registry state unavailable",
        )
    })
}

fn map_join_error(error: &tauri::Error) -> ModelError {
    ModelError::new(ModelErrorCode::InferenceFailed, error.to_string())
}

#[tauri::command]
pub async fn models_list(
    state: State<'_, ModelRegistryState>,
    filter: Option<ModelListFilter>,
) -> Result<Vec<ModelRecord>, ModelError> {
    let registry = Arc::clone(&state.0);
    spawn_blocking(move || Ok(lock_registry(&registry)?.list(filter.as_ref())))
        .await
        .map_err(|error| map_join_error(&error))?
}

#[tauri::command]
pub async fn models_get(
    state: State<'_, ModelRegistryState>,
    model_id: String,
) -> Result<ModelRecord, ModelError> {
    let registry = Arc::clone(&state.0);
    spawn_blocking(move || lock_registry(&registry)?.get(&model_id))
        .await
        .map_err(|error| map_join_error(&error))?
}

#[tauri::command]
pub async fn models_import_file(
    window: WebviewWindow,
    state: State<'_, ModelRegistryState>,
    options: Option<ImportModelOptions>,
) -> Result<Option<ModelRecord>, ModelError> {
    let dialog = window
        .dialog()
        .file()
        .add_filter("Model Weights", &["onnx", "gguf"]);
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&window);

    let selected = spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|error| map_join_error(&error))?;
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected
        .into_path()
        .map_err(|error| ModelError::new(ModelErrorCode::InvalidModel, error.to_string()))?;

    let options = options.unwrap_or_default();
    let registry = Arc::clone(&state.0);
    spawn_blocking(move || {
        let mut guard = lock_registry(&registry)?;
        guard
            .import_path(
                &path,
                options.import_mode.unwrap_or(ModelImportMode::Reference),
                options.name,
                options.tags,
            )
            .map(Some)
    })
    .await
    .map_err(|error| map_join_error(&error))?
}

#[tauri::command]
pub async fn models_import_dir(
    window: WebviewWindow,
    state: State<'_, ModelRegistryState>,
    options: Option<ImportModelOptions>,
) -> Result<Option<ModelRecord>, ModelError> {
    let dialog = window.dialog().file();
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&window);

    let selected = spawn_blocking(move || dialog.blocking_pick_folder())
        .await
        .map_err(|error| map_join_error(&error))?;
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected
        .into_path()
        .map_err(|error| ModelError::new(ModelErrorCode::InvalidModel, error.to_string()))?;

    let options = options.unwrap_or_default();
    let registry = Arc::clone(&state.0);
    spawn_blocking(move || {
        let mut guard = lock_registry(&registry)?;
        guard
            .import_path(
                &path,
                options.import_mode.unwrap_or(ModelImportMode::Reference),
                options.name,
                options.tags,
            )
            .map(Some)
    })
    .await
    .map_err(|error| map_join_error(&error))?
}

#[tauri::command]
pub async fn models_update_meta(
    state: State<'_, ModelRegistryState>,
    model_id: String,
    patch: ModelMetaPatch,
) -> Result<ModelRecord, ModelError> {
    let registry = Arc::clone(&state.0);
    spawn_blocking(move || lock_registry(&registry)?.update_meta(&model_id, patch))
        .await
        .map_err(|error| map_join_error(&error))?
}

#[tauri::command]
pub async fn models_relink(
    window: WebviewWindow,
    state: State<'_, ModelRegistryState>,
    model_id: String,
) -> Result<Option<ModelRecord>, ModelError> {
    let registry = Arc::clone(&state.0);
    let existing = {
        let lookup_id = model_id.clone();
        let lookup_registry = Arc::clone(&registry);
        spawn_blocking(move || lock_registry(&lookup_registry)?.get(&lookup_id))
            .await
            .map_err(|error| map_join_error(&error))??
    };
    if existing.import_mode != ModelImportMode::Reference {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "managed models cannot be relinked",
        ));
    }

    let dialog = window.dialog().file();
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&window);

    let selected = if existing.is_directory {
        spawn_blocking(move || dialog.blocking_pick_folder())
            .await
            .map_err(|error| map_join_error(&error))?
    } else {
        let dialog = dialog.add_filter("Model Weights", &["onnx", "gguf"]);
        spawn_blocking(move || dialog.blocking_pick_file())
            .await
            .map_err(|error| map_join_error(&error))?
    };

    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected
        .into_path()
        .map_err(|error| ModelError::new(ModelErrorCode::InvalidModel, error.to_string()))?;

    spawn_blocking(move || lock_registry(&registry)?.relink(&model_id, &path).map(Some))
        .await
        .map_err(|error| map_join_error(&error))?
}

#[tauri::command]
pub async fn models_remove(
    state: State<'_, ModelRegistryState>,
    model_id: String,
) -> Result<(), ModelError> {
    let registry = Arc::clone(&state.0);
    spawn_blocking(move || lock_registry(&registry)?.remove(&model_id))
        .await
        .map_err(|error| map_join_error(&error))?
}

#[tauri::command]
pub async fn models_read_asset(
    state: State<'_, ModelRegistryState>,
    model_id: String,
    relative_path: String,
) -> Result<String, ModelError> {
    let registry = Arc::clone(&state.0);
    spawn_blocking(move || lock_registry(&registry)?.read_asset_text(&model_id, &relative_path))
        .await
        .map_err(|error| map_join_error(&error))?
}
