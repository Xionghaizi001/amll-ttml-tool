mod models;
mod session_files;

#[derive(serde::Deserialize)]
struct HttpRequestData {
    url: String,
    method: Option<String>,
    headers: Option<std::collections::HashMap<String, String>>,
    body: Option<String>,
    timeout_ms: Option<u64>,
    max_response_bytes: Option<usize>,
}

#[derive(serde::Serialize)]
struct HttpResponseData {
    ok: bool,
    status: u16,
    status_text: String,
    headers: std::collections::HashMap<String, String>,
    body: Vec<u8>,
}

#[tauri::command]
async fn http_request(request: HttpRequestData) -> Result<HttpResponseData, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "http client unavailable".to_owned())?;
    let method = request.method.as_deref().unwrap_or("GET").parse::<reqwest::Method>()
        .map_err(|_| "invalid method".to_owned())?;
    let mut builder = client.request(method, &request.url);
    if let Some(headers) = request.headers {
        let headers = headers.into_iter().map(|(name, value)| {
            Ok((reqwest::header::HeaderName::try_from(name).map_err(|_| "invalid headers".to_owned())?,
                reqwest::header::HeaderValue::try_from(value).map_err(|_| "invalid headers".to_owned())?))
        }).collect::<Result<reqwest::header::HeaderMap, String>>()?;
        builder = builder.headers(headers);
    }
    if let Some(body) = request.body { builder = builder.body(body); }
    if let Some(timeout_ms) = request.timeout_ms {
        builder = builder.timeout(std::time::Duration::from_millis(timeout_ms));
    }
    let mut response = builder.send().await.map_err(|_| "network unavailable".to_owned())?;
    let status = response.status();
    let headers = response.headers().iter().filter_map(|(name, value)|
        Some((name.to_string(), value.to_str().ok()?.to_owned()))).collect();
    if let Some(limit) = request.max_response_bytes {
        if response.content_length().is_some_and(|length| length > limit as u64) {
            return Err("响应超过大小限制".to_owned());
        }
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "network unavailable".to_owned())? {
        if request.max_response_bytes.is_some_and(|limit| chunk.len() > limit.saturating_sub(body.len())) {
            return Err("响应超过大小限制".to_owned());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(HttpResponseData { ok: status.is_success(), status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or("").to_owned(), headers, body })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
#[allow(clippy::missing_panics_doc)]
pub fn run() {
    let builder = tauri::Builder::default()
        // Older desktop builds cached a web entry point that never calls window.show().
        // Run before the cached page, which cannot load a fix from the new frontend.
        .append_invoke_initialization_script(
            r#"
            if (location.hostname === 'tauri.localhost' &&
                navigator.serviceWorker?.controller?.scriptURL === location.origin + '/sw.js') {
                navigator.serviceWorker.getRegistration()
                    .then(registration => registration?.unregister())
                    .then(removed => { if (removed) location.reload(); })
                    .catch(console.error);
            }
            "#,
        )
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_decorum::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(if cfg!(debug_assertions) {
                    log::LevelFilter::Info
                } else {
                    log::LevelFilter::Warn
                })
                .level_for(module_path!(), log::LevelFilter::Info)
                .build(),
        )
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
        .manage(session_files::FileSessionState::default())
        .on_page_load(|webview, payload| {
            session_files::on_page_load(webview, payload);
            models::commands::on_page_load(webview, payload);
        });

    #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    builder
        .setup(|app| {
            use tauri::Manager;
            log::info!("Starting AMLL TTML Tool {}", app.package_info().version);
            let model_registry = app.path().app_data_dir()
                .map_err(|_| models::error::ModelError::new(
                    models::error::ModelErrorCode::InvalidModel,
                    "model storage unavailable",
                ))
                .and_then(|dir| models::commands::ModelRegistryState::load_or_init(dir.join("models")))
                .unwrap_or_else(|error| {
                    log::error!("Model registry unavailable: {error}");
                    models::commands::ModelRegistryState(std::sync::Arc::new(std::sync::Mutex::new(
                        models::registry::ModelRegistry::unavailable(error),
                    )))
                });
            app.manage(model_registry);
            let store = models::runtime::RuntimeStore::new(
                app.path().app_data_dir().ok().map(|dir| dir.join("model-runtimes")),
            );
            app.manage(models::commands::ModelSessionManagerState(std::sync::Arc::new(
                models::session_manager::ModelSessionManager::desktop(store.clone()),
            )));
            app.manage(store);
            models::idle::start(&app.state::<models::commands::ModelSessionManagerState>().0);
            #[cfg(target_os = "macos")]
            {
                use tao::rwh_06::HasWindowHandle;
                use tauri_plugin_decorum::WebviewWindowExt;

                let main_window = app.get_webview_window("main").unwrap();
                main_window.set_traffic_lights_inset(16.0, 20.0).unwrap();
                main_window.make_transparent().unwrap();
                let main_window_clone = main_window.clone();
                main_window.on_window_event(move |evt| {
                    if let tauri::WindowEvent::Resized(_) = evt {
                        main_window_clone
                            .set_traffic_lights_inset(16.0, 20.0)
                            .unwrap();
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(models::commands::main_window_only(tauri::generate_handler![
            http_request,
            session_files::take_startup_file,
            session_files::pick_session_file,
            session_files::read_session_file_text,
            session_files::read_session_file_chunk,
            session_files::write_session_file,
            session_files::close_session_file,
            models::commands::models_create_owner,
            models::commands::models_list,
            models::commands::models_get,
            models::commands::models_import_file,
            models::commands::models_import_dir,
            models::commands::models_update_meta,
            models::commands::models_relink,
            models::commands::models_remove,
            models::commands::models_read_asset,
            models::commands::models_runtime_info,
            models::commands::models_runtime_status,
            models::commands::models_manage_runtime,
            models::commands::models_open_tensor_session,
            models::commands::models_run_tensor,
            models::commands::models_cancel_request,
            models::commands::models_close_session,
            models::commands::models_release_owner_sessions,
            models::commands::models_list_sessions,
            models::commands::models_resident_counts,
            models::commands::models_unload_model,
            models::commands::models_tokenize,
            models::commands::models_detokenize,
            models::commands::models_open_text_session,
            models::commands::models_count_tokens,
            models::commands::models_generate_text,
            models::commands::models_open_embedding_session,
            models::commands::models_embed,
        ]))
        .run(tauri::generate_context!())
        .inspect_err(|error| log::error!("Tauri startup failed: {error}"))
        .expect("error while running tauri application");
}
