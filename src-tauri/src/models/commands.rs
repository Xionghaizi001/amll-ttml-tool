use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::Deserialize;
use tauri::{
    Manager, State, Webview, WebviewWindow,
    async_runtime::spawn_blocking,
    ipc::{Channel, InvokeBody, Request, Response},
    webview::{PageLoadEvent, PageLoadPayload},
};
use tauri_plugin_dialog::DialogExt;

use super::{
    engine::{EmbeddingSessionOptions, TensorSessionOptions, TextSessionOptions},
    error::{ModelError, ModelErrorCode},
    inference::{
        EmbedRequest, TextGenerateChunk, TextGenerateRequest, TextGenerateResult, TokenizeOptions,
        TokenizeResult,
    },
    llama_backend::LlamaCppBackend,
    metadata::{ModelImportMode, ModelRecord, RuntimeInfo},
    ort_backend::OrtBackend,
    packet::{decode_tensor_packet, encode_tensor_packet},
    registry::{ModelListFilter, ModelMetaPatch, ModelRegistry},
    session_manager::{
        ActiveSessionSummary, ModelSessionManager, OpenedEmbeddingSession, OpenedTensorSession,
        OpenedTextSession, SessionBudget,
    },
};

const SESSION_ID_HEADER: &str = "x-amll-session-id";
const REQUEST_ID_HEADER: &str = "x-amll-request-id";
const OWNER_HEADER: &str = "x-amll-owner";
const TIMEOUT_MS_HEADER: &str = "x-amll-timeout-ms";

pub struct ModelRegistryState(pub Arc<Mutex<ModelRegistry>>);

pub struct ModelSessionManagerState(pub Arc<ModelSessionManager>);

impl ModelSessionManagerState {
    #[must_use]
    pub fn default_desktop() -> Self {
        Self(Arc::new(ModelSessionManager::new(
            vec![
                Arc::new(OrtBackend::new()),
                Arc::new(LlamaCppBackend::new()),
            ],
            SessionBudget::default(),
        )))
    }
}

pub fn on_page_load(webview: &Webview, payload: &PageLoadPayload<'_>) {
    if webview.label() == "main"
        && payload.event() == PageLoadEvent::Started
        && let Some(state) = webview.try_state::<ModelSessionManagerState>()
    {
        state.0.reset_all_sessions();
    }
}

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
    let guard = registry.lock().map_err(|_| {
        ModelError::new(
            ModelErrorCode::InferenceFailed,
            "model registry state unavailable",
        )
    })?;
    guard.ensure_available()?;
    Ok(guard)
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
    registry_state: State<'_, ModelRegistryState>,
    sessions_state: State<'_, ModelSessionManagerState>,
    model_id: String,
) -> Result<(), ModelError> {
    let sessions = Arc::clone(&sessions_state.0);
    let _ = sessions.release_model_sessions(&model_id);
    let registry = Arc::clone(&registry_state.0);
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

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub fn models_runtime_info(sessions_state: State<'_, ModelSessionManagerState>) -> RuntimeInfo {
    sessions_state.0.runtime_info()
}

#[tauri::command]
pub async fn models_open_tensor_session(
    registry_state: State<'_, ModelRegistryState>,
    sessions_state: State<'_, ModelSessionManagerState>,
    owner: String,
    model_id: String,
    options: Option<TensorSessionOptions>,
) -> Result<OpenedTensorSession, ModelError> {
    let registry = Arc::clone(&registry_state.0);
    let sessions = Arc::clone(&sessions_state.0);
    let options = options.unwrap_or_default();

    spawn_blocking(move || {
        let (format, files) = {
            let guard = lock_registry(&registry)?;
            let record = guard.get(&model_id)?;
            let files = guard.resolve_files(&model_id)?;
            drop(guard);
            (record.format, files)
        };
        sessions.open_tensor_session_blocking(&owner, &model_id, format, &files, &options)
    })
    .await
    .map_err(|error| map_join_error(&error))?
}

fn header_str<'a>(request: &'a Request<'_>, name: &str) -> Option<&'a str> {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

#[tauri::command]
pub async fn models_run_tensor(
    sessions_state: State<'_, ModelSessionManagerState>,
    request: Request<'_>,
) -> Result<Response, ModelError> {
    let session_id = header_str(&request, SESSION_ID_HEADER)
        .ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::InvalidInput,
                format!("missing required header '{SESSION_ID_HEADER}'"),
            )
        })?
        .to_owned();
    let request_id = header_str(&request, REQUEST_ID_HEADER).map(str::to_owned);
    let expected_owner = header_str(&request, OWNER_HEADER).map(str::to_owned);
    let timeout_ms = match header_str(&request, TIMEOUT_MS_HEADER) {
        Some(raw) => Some(raw.parse::<u64>().map_err(|_| {
            ModelError::new(
                ModelErrorCode::InvalidInput,
                format!("invalid '{TIMEOUT_MS_HEADER}' header value"),
            )
        })?),
        None => None,
    };

    let (session, cancel_token, guard) = sessions_state.0.acquire_tensor_session(
        &session_id,
        expected_owner.as_deref(),
        request_id,
    )?;

    let packet_bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes,
        InvokeBody::Json(_) => {
            return Err(ModelError::new(
                ModelErrorCode::InvalidInput,
                "tensor inference expects raw binary InvokeBody",
            ));
        }
    };

    let input_tensors = decode_tensor_packet(packet_bytes)?;
    let worker_cancel = cancel_token.clone();
    let inference_task = spawn_blocking(move || {
        // Drop the backend handle before returning its slot to the scheduler.
        let (_guard, session) = (guard, session);
        if worker_cancel.is_cancelled() {
            return Err(ModelError::new(
                ModelErrorCode::Cancelled,
                "tensor inference cancelled before execution",
            ));
        }
        let outputs = session.run_cancellable(input_tensors, &worker_cancel)?;
        if worker_cancel.is_cancelled() {
            return Err(ModelError::new(
                ModelErrorCode::Cancelled,
                "tensor inference cancelled",
            ));
        }
        encode_tensor_packet(&outputs)
    });

    let encoded_output = match timeout_ms.filter(|&ms| ms > 0) {
        Some(ms) => {
            let sleep = tokio::time::sleep(Duration::from_millis(ms));
            tokio::pin!(sleep);
            tokio::select! {
                result = inference_task => {
                    result.map_err(|error| map_join_error(&error))??
                }
                () = cancel_token.cancelled() => {
                    return Err(ModelError::new(
                        ModelErrorCode::Cancelled,
                        "tensor inference cancelled",
                    ));
                }
                () = &mut sleep => {
                    cancel_token.cancel();
                    return Err(ModelError::new(
                        ModelErrorCode::Timeout,
                        format!("tensor inference timed out after {ms} ms"),
                    ));
                }
            }
        }
        None => {
            tokio::select! {
                result = inference_task => {
                    result.map_err(|error| map_join_error(&error))??
                }
                () = cancel_token.cancelled() => {
                    return Err(ModelError::new(
                        ModelErrorCode::Cancelled,
                        "tensor inference cancelled",
                    ));
                }
            }
        }
    };

    Ok(Response::new(encoded_output))
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub fn models_cancel_request(
    sessions_state: State<'_, ModelSessionManagerState>,
    request_id: &str,
) -> Result<bool, ModelError> {
    sessions_state.0.cancel_request(request_id)
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub fn models_close_session(
    sessions_state: State<'_, ModelSessionManagerState>,
    session_id: &str,
) -> Result<bool, ModelError> {
    sessions_state.0.close_session(session_id)
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub fn models_release_owner_sessions(
    sessions_state: State<'_, ModelSessionManagerState>,
    owner: &str,
) -> Result<usize, ModelError> {
    sessions_state.0.release_owner_sessions(owner)
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub fn models_list_sessions(
    sessions_state: State<'_, ModelSessionManagerState>,
) -> Result<Vec<ActiveSessionSummary>, ModelError> {
    sessions_state.0.list_sessions()
}

#[tauri::command]
pub async fn models_tokenize(
    sessions_state: State<'_, ModelSessionManagerState>,
    session_id: String,
    text: String,
    options: Option<TokenizeOptions>,
) -> Result<TokenizeResult, ModelError> {
    let (session, _cancel, _guard) = sessions_state
        .0
        .acquire_tensor_session(&session_id, None, None)?;
    let options = options.unwrap_or_default();
    spawn_blocking(move || {
        let tokenizer = session.tokenizer().ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::CapabilityMismatch,
                "model session does not have an attached tokenizer",
            )
        })?;
        tokenizer.encode(&text, options)
    })
    .await
    .map_err(|error| map_join_error(&error))?
}

#[tauri::command]
pub async fn models_detokenize(
    sessions_state: State<'_, ModelSessionManagerState>,
    session_id: String,
    ids: Vec<i32>,
    skip_special_tokens: Option<bool>,
) -> Result<String, ModelError> {
    let (session, _cancel, _guard) = sessions_state
        .0
        .acquire_tensor_session(&session_id, None, None)?;
    let skip_special = skip_special_tokens.unwrap_or(true);
    spawn_blocking(move || {
        let tokenizer = session.tokenizer().ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::CapabilityMismatch,
                "model session does not have an attached tokenizer",
            )
        })?;
        tokenizer.decode(&ids, skip_special)
    })
    .await
    .map_err(|error| map_join_error(&error))?
}

#[tauri::command]
pub async fn models_open_text_session(
    registry_state: State<'_, ModelRegistryState>,
    sessions_state: State<'_, ModelSessionManagerState>,
    owner: String,
    model_id: String,
    options: Option<TextSessionOptions>,
) -> Result<OpenedTextSession, ModelError> {
    let registry = Arc::clone(&registry_state.0);
    let sessions = Arc::clone(&sessions_state.0);
    let options = options.unwrap_or_default();

    spawn_blocking(move || {
        let (format, files) = {
            let guard = lock_registry(&registry)?;
            let record = guard.get(&model_id)?;
            let files = guard.resolve_files(&model_id)?;
            drop(guard);
            (record.format, files)
        };
        sessions.open_text_session_blocking(&owner, &model_id, format, &files, &options)
    })
    .await
    .map_err(|error| map_join_error(&error))?
}

#[tauri::command]
pub async fn models_count_tokens(
    sessions_state: State<'_, ModelSessionManagerState>,
    session_id: String,
    text: String,
    owner: Option<String>,
) -> Result<u32, ModelError> {
    let sessions = Arc::clone(&sessions_state.0);
    let (session, _cancel, _guard) =
        sessions.acquire_text_session(&session_id, owner.as_deref(), None)?;
    let result = spawn_blocking(move || session.count_tokens(&text))
        .await
        .map_err(|error| map_join_error(&error))?;
    if result.is_err() {
        let _ = sessions.evict_if_unhealthy(&session_id);
    }
    result
}

#[tauri::command]
pub async fn models_generate_text(
    sessions_state: State<'_, ModelSessionManagerState>,
    session_id: String,
    request: TextGenerateRequest,
    on_chunk: Channel<TextGenerateChunk>,
    request_id: Option<String>,
    owner: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<TextGenerateResult, ModelError> {
    let sessions = Arc::clone(&sessions_state.0);
    let (session, cancel_token, guard) =
        sessions.acquire_text_session(&session_id, owner.as_deref(), request_id)?;

    let worker_cancel = cancel_token.clone();
    let generation_task = spawn_blocking(move || {
        // Drop the backend handle before returning its slot to the scheduler.
        let (_guard, session) = (guard, session);
        if worker_cancel.is_cancelled() {
            return Err(ModelError::new(
                ModelErrorCode::Cancelled,
                "text generation cancelled before execution",
            ));
        }
        session.generate_cancellable(
            &request,
            &mut |chunk| !worker_cancel.is_cancelled() && on_chunk.send(chunk).is_ok(),
            &worker_cancel,
        )
    });

    let outcome = match timeout_ms.filter(|&ms| ms > 0) {
        Some(ms) => {
            let sleep = tokio::time::sleep(Duration::from_millis(ms));
            tokio::pin!(sleep);
            tokio::select! {
                result = generation_task => {
                    result.map_err(|error| map_join_error(&error))?
                }
                () = cancel_token.cancelled() => {
                    Err(ModelError::new(
                        ModelErrorCode::Cancelled,
                        "text generation cancelled",
                    ))
                }
                () = &mut sleep => {
                    cancel_token.cancel();
                    Err(ModelError::new(
                        ModelErrorCode::Timeout,
                        format!("text generation timed out after {ms} ms"),
                    ))
                }
            }
        }
        None => {
            tokio::select! {
                result = generation_task => {
                    result.map_err(|error| map_join_error(&error))?
                }
                () = cancel_token.cancelled() => {
                    Err(ModelError::new(
                        ModelErrorCode::Cancelled,
                        "text generation cancelled",
                    ))
                }
            }
        }
    };

    if outcome.is_err() {
        let _ = sessions.evict_if_unhealthy(&session_id);
    }
    outcome
}

#[tauri::command]
pub async fn models_open_embedding_session(
    registry_state: State<'_, ModelRegistryState>,
    sessions_state: State<'_, ModelSessionManagerState>,
    owner: String,
    model_id: String,
    options: Option<EmbeddingSessionOptions>,
) -> Result<OpenedEmbeddingSession, ModelError> {
    let registry = Arc::clone(&registry_state.0);
    let sessions = Arc::clone(&sessions_state.0);
    let options = options.unwrap_or_default();

    spawn_blocking(move || {
        let (format, files) = {
            let guard = lock_registry(&registry)?;
            let record = guard.get(&model_id)?;
            let files = guard.resolve_files(&model_id)?;
            drop(guard);
            (record.format, files)
        };
        sessions.open_embedding_session_blocking(&owner, &model_id, format, &files, &options)
    })
    .await
    .map_err(|error| map_join_error(&error))?
}

#[tauri::command]
pub async fn models_embed(
    sessions_state: State<'_, ModelSessionManagerState>,
    session_id: String,
    request: EmbedRequest,
    request_id: Option<String>,
    owner: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<Response, ModelError> {
    let sessions = Arc::clone(&sessions_state.0);
    let (session, cancel_token, guard) =
        sessions.acquire_embedding_session(&session_id, owner.as_deref(), request_id)?;

    let worker_cancel = cancel_token.clone();
    let embed_task = spawn_blocking(move || {
        // Drop the backend handle before returning its slot to the scheduler.
        let (_guard, session) = (guard, session);
        if worker_cancel.is_cancelled() {
            return Err(ModelError::new(
                ModelErrorCode::Cancelled,
                "embedding cancelled before execution",
            ));
        }
        let tensor = session.embed_cancellable(&request, &worker_cancel)?;
        if worker_cancel.is_cancelled() {
            return Err(ModelError::new(
                ModelErrorCode::Cancelled,
                "embedding cancelled",
            ));
        }
        encode_tensor_packet(&[tensor])
    });

    let encoded_output = match timeout_ms.filter(|&ms| ms > 0) {
        Some(ms) => {
            let sleep = tokio::time::sleep(Duration::from_millis(ms));
            tokio::pin!(sleep);
            tokio::select! {
                result = embed_task => {
                    result.map_err(|error| map_join_error(&error))?
                }
                () = cancel_token.cancelled() => {
                    Err(ModelError::new(
                        ModelErrorCode::Cancelled,
                        "embedding cancelled",
                    ))
                }
                () = &mut sleep => {
                    cancel_token.cancel();
                    Err(ModelError::new(
                        ModelErrorCode::Timeout,
                        format!("embedding timed out after {ms} ms"),
                    ))
                }
            }
        }
        None => {
            tokio::select! {
                result = embed_task => {
                    result.map_err(|error| map_join_error(&error))?
                }
                () = cancel_token.cancelled() => {
                    Err(ModelError::new(
                        ModelErrorCode::Cancelled,
                        "embedding cancelled",
                    ))
                }
            }
        }
    };

    match encoded_output {
        Ok(bytes) => Ok(Response::new(bytes)),
        Err(error) => {
            let _ = sessions.evict_if_unhealthy(&session_id);
            Err(error)
        }
    }
}
