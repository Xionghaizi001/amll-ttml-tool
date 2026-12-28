use std::{
    ffi::OsString,
    io::{Read, Seek},
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use tauri::async_runtime::block_on;
use uuid::Uuid;

use super::{
    embedding_utils::pack_embeddings_tensor,
    engine::{
        EmbeddingSession, EmbeddingSessionOptions, ModelBackend, ResolvedModelFiles,
        TextGenerationSession, TextSessionOptions,
    },
    error::{ModelError, ModelErrorCode},
    gguf_probe::probe_gguf_header,
    inference::{
        EmbedRequest, TextChatRole, TextGenerateChunk, TextGenerateFinishReason, TextGenerateMode,
        TextGenerateRequest, TextGenerateResult, TextGenerateUsage, TextResponseFormat,
    },
    metadata::{ExecutionProvider, ModelCapability, ModelFormat},
    packet::TensorData,
    session_manager::RequestCancellation,
};

const DEFAULT_STARTUP_TIMEOUT_MS: u64 = 120_000;
const HEALTH_POLL_INTERVAL_MS: u64 = 50;
const MAX_TEXT_GENERATION_TOKENS: u32 = 32_768;
const DEFAULT_CONTEXT_LENGTH: u32 = 4096;
const DEFAULT_GPU_LAYERS: u32 = 99;

#[derive(Debug, Clone)]
pub struct LlamaServerSpawnSpec {
    pub model_path: PathBuf,
    pub host: String,
    pub port: u16,
    pub api_key: String,
    pub context_length: Option<u32>,
    pub gpu_layers: Option<u32>,
    pub device: Option<String>,
    pub threads: Option<usize>,
    pub embedding: bool,
}

pub trait LlamaServerProcess: Send {
    fn is_alive(&mut self) -> bool;
    fn exit_summary(&mut self) -> Option<String>;
    fn kill(&mut self);
}

pub trait LlamaProcessSpawner: Send + Sync {
    fn is_available(&self) -> bool;

    fn preferred_device(&self, _provider: Option<ExecutionProvider>) -> Option<String> {
        None
    }

    /// # Errors
    /// Returns an error when the installed runtime cannot enumerate devices.
    fn probe(&self) -> Result<Vec<ExecutionProvider>, ModelError> {
        if self.is_available() {
            Ok(vec![ExecutionProvider::Cpu])
        } else {
            Err(ModelError::new(
                ModelErrorCode::UnsupportedPlatform,
                "llama-server unavailable",
            ))
        }
    }

    /// Spawns a `llama-server` process configured by `spec`.
    ///
    /// # Errors
    /// Returns `ModelError` if the binary is missing or fails to launch.
    fn spawn(&self, spec: &LlamaServerSpawnSpec)
    -> Result<Box<dyn LlamaServerProcess>, ModelError>;
}

struct ChildLlamaProcess {
    child: Child,
    exit_note: Option<String>,
}

impl LlamaServerProcess for ChildLlamaProcess {
    fn is_alive(&mut self) -> bool {
        if self.exit_note.is_some() {
            return false;
        }
        match self.child.try_wait() {
            Ok(None) => true,
            Ok(Some(status)) => {
                // Native diagnostics can include local paths and command-line secrets.
                self.exit_note = Some(format!("exited with {status}"));
                false
            }
            Err(error) => {
                self.exit_note = Some(format!("failed to query process status: {error}"));
                false
            }
        }
    }

    fn exit_summary(&mut self) -> Option<String> {
        let _ = self.is_alive();
        self.exit_note.clone()
    }

    fn kill(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if self.exit_note.is_none() {
            self.exit_note = Some("terminated".to_owned());
        }
    }
}

impl Drop for ChildLlamaProcess {
    fn drop(&mut self) {
        self.kill();
    }
}

/// Builds the CLI arguments passed to `llama-server`.
#[must_use]
pub fn build_llama_server_args(spec: &LlamaServerSpawnSpec) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        OsString::from("--model"),
        spec.model_path.as_os_str().to_os_string(),
        OsString::from("--host"),
        OsString::from(&spec.host),
        OsString::from("--port"),
        OsString::from(spec.port.to_string()),
    ];

    if let Some(ctx) = spec.context_length.filter(|&value| value > 0) {
        args.push(OsString::from("--ctx-size"));
        args.push(OsString::from(ctx.to_string()));
    }
    if let Some(gpu_layers) = spec.gpu_layers {
        args.push(OsString::from("--n-gpu-layers"));
        args.push(OsString::from(gpu_layers.to_string()));
        if gpu_layers == 0 {
            args.extend([OsString::from("--device"), OsString::from("none")]);
        } else if let Some(device) = &spec.device {
            args.extend([OsString::from("--device"), OsString::from(device)]);
        }
    }
    if let Some(threads) = spec.threads.filter(|&value| value > 0) {
        args.push(OsString::from("--threads"));
        args.push(OsString::from(threads.to_string()));
    }
    if spec.embedding {
        args.push(OsString::from("--embedding"));
    }

    args
}

fn is_server_binary(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    path.is_file()
}

#[derive(Default)]
pub(super) struct LlamaDevices {
    pub(super) providers: Vec<ExecutionProvider>,
    cuda: Option<String>,
    vulkan: Option<String>,
}

impl LlamaDevices {
    pub(super) fn select(&self, provider: Option<ExecutionProvider>) -> Option<String> {
        let provider = provider
            .filter(|p| *p != ExecutionProvider::Auto)
            .or_else(|| self.providers.first().copied())?;
        match provider {
            ExecutionProvider::Cuda => self.cuda.clone(),
            ExecutionProvider::Vulkan => self.vulkan.clone(),
            _ => None,
        }
    }
}

pub(super) fn detected_devices(output: &str, adapter: Option<&str>) -> LlamaDevices {
    let mut devices = LlamaDevices::default();
    let mut has_vulkan = false;
    let mut cuda_matches = false;
    for line in output
        .lines()
        .skip_while(|line| !line.contains("Available devices:"))
    {
        let Some((device, description)) = line.trim().split_once(':') else {
            continue;
        };
        let name = device.trim_end_matches(|c: char| c.is_ascii_digit());
        if name == device {
            continue;
        }
        // Device indices are local to each backend and may differ from DXGI.
        let matches_adapter = adapter.is_some_and(|adapter| {
            let description = description.trim();
            description.eq_ignore_ascii_case(adapter)
                || description
                    .rsplit_once(" (")
                    .is_some_and(|(model, _)| model.eq_ignore_ascii_case(adapter))
        });
        match name {
            "CUDA" if matches_adapter || devices.cuda.is_none() => {
                devices.cuda = Some(device.to_owned());
                cuda_matches = matches_adapter;
            }
            "Vulkan" => {
                has_vulkan = true;
                if matches_adapter {
                    devices.vulkan = Some(device.to_owned());
                }
            }
            _ => {}
        }
    }
    if devices.cuda.is_some() {
        devices.providers.push(ExecutionProvider::Cuda);
    }
    if has_vulkan {
        devices.providers.push(ExecutionProvider::Vulkan);
    }
    if devices.vulkan.is_some() && !cuda_matches {
        devices.providers.reverse();
    }
    devices.providers.push(ExecutionProvider::Cpu);
    devices
}

struct CommandLlamaSpawner {
    binary: PathBuf,
    devices: OnceLock<LlamaDevices>,
}

impl CommandLlamaSpawner {
    fn command(&self) -> Result<Command, ModelError> {
        let directory = self
            .binary
            .parent()
            .filter(|_| self.is_available())
            .ok_or_else(|| {
                ModelError::new(
                    ModelErrorCode::UnsupportedPlatform,
                    "llama-server unavailable",
                )
            })?;
        let mut cmd = Command::new(&self.binary);
        cmd.current_dir(directory)
            .env_remove("GGML_BACKEND_PATH")
            .env_remove("LLAMA_ARG_API_KEY_FILE")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        Ok(cmd)
    }

    fn devices(&self) -> Result<&LlamaDevices, ModelError> {
        if let Some(devices) = self.devices.get() {
            return Ok(devices);
        }
        // Different llama.cpp builds print the device list to stdout or stderr.
        let failed = |_| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                "llama-server device probe failed",
            )
        };
        let mut output = tempfile::tempfile().map_err(failed)?;
        let mut child = self
            .command()?
            .arg("--list-devices")
            .stdout(output.try_clone().map_err(failed)?)
            .stderr(output.try_clone().map_err(failed)?)
            .spawn()
            .map_err(failed)?;
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            match child.try_wait() {
                Ok(Some(status)) if status.success() => break,
                Ok(Some(_)) => {
                    return Err(ModelError::new(
                        ModelErrorCode::InferenceFailed,
                        "llama-server failed to initialize",
                    ));
                }
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(50)),
                result => {
                    let _ = child.kill();
                    let _ = child.wait();
                    result.map_err(failed)?;
                    return Err(ModelError::new(
                        ModelErrorCode::Timeout,
                        "llama-server device probe timed out",
                    ));
                }
            }
        }
        output.rewind().map_err(failed)?;
        let mut bytes = Vec::new();
        output
            .take(128 * 1024)
            .read_to_end(&mut bytes)
            .map_err(failed)?;
        let list = String::from_utf8_lossy(&bytes);
        if !list.contains("Available devices:") {
            return Err(ModelError::new(
                ModelErrorCode::InferenceFailed,
                "llama-server returned no device list",
            ));
        }
        #[cfg(windows)]
        let adapter = super::gpu::preferred_adapter_name();
        #[cfg(not(windows))]
        let adapter: Option<String> = None;
        Ok(self
            .devices
            .get_or_init(|| detected_devices(&list, adapter.as_deref())))
    }
}

impl LlamaProcessSpawner for CommandLlamaSpawner {
    fn is_available(&self) -> bool {
        self.binary.is_absolute() && is_server_binary(&self.binary)
    }

    fn probe(&self) -> Result<Vec<ExecutionProvider>, ModelError> {
        Ok(self.devices()?.providers.clone())
    }

    fn preferred_device(&self, provider: Option<ExecutionProvider>) -> Option<String> {
        self.devices().ok()?.select(provider)
    }

    fn spawn(
        &self,
        spec: &LlamaServerSpawnSpec,
    ) -> Result<Box<dyn LlamaServerProcess>, ModelError> {
        let child = self
            .command()?
            .args(build_llama_server_args(spec))
            .env("LLAMA_API_KEY", &spec.api_key)
            .spawn()
            .map_err(|error| {
                ModelError::new(
                    ModelErrorCode::UnsupportedPlatform,
                    format!("failed to spawn llama-server: {error}"),
                )
            })?;
        Ok(Box::new(ChildLlamaProcess {
            child,
            exit_note: None,
        }))
    }
}
fn allocate_loopback_port() -> Result<u16, ModelError> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|error| {
        ModelError::new(
            ModelErrorCode::InferenceFailed,
            format!("failed to allocate loopback port for llama-server: {error}"),
        )
    })?;
    let port = listener
        .local_addr()
        .map_err(|error| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                format!("failed to inspect loopback port: {error}"),
            )
        })?
        .port();
    drop(listener);
    Ok(port)
}

fn generate_api_key() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn build_loopback_client() -> Result<Client, ModelError> {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .read_timeout(Duration::from_secs(300))
        .timeout(Duration::from_secs(3600))
        .build()
        .map_err(|error| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                format!("failed to initialize loopback HTTP client: {error}"),
            )
        })
}

struct ManagedLlamaSidecar {
    base_url: String,
    api_key: String,
    client: Client,
    process: Mutex<Box<dyn LlamaServerProcess>>,
    healthy: AtomicBool,
}

impl ManagedLlamaSidecar {
    fn start(
        spawner: &dyn LlamaProcessSpawner,
        spec: &LlamaServerSpawnSpec,
        startup_timeout: Duration,
    ) -> Result<Self, ModelError> {
        let client = build_loopback_client()?;
        let base_url = format!("http://{}:{}", spec.host, spec.port);
        let process = spawner.spawn(spec)?;

        let sidecar = Self {
            base_url,
            api_key: spec.api_key.clone(),
            client,
            process: Mutex::new(process),
            healthy: AtomicBool::new(false),
        };

        sidecar.wait_until_healthy(startup_timeout)?;
        sidecar.healthy.store(true, Ordering::Release);
        Ok(sidecar)
    }

    fn wait_until_healthy(&self, timeout: Duration) -> Result<(), ModelError> {
        let deadline = Instant::now() + timeout;
        let health_url = format!("{}/health", self.base_url);

        loop {
            if let Some(reason) = self.check_exited() {
                return Err(ModelError::new(
                    ModelErrorCode::InvalidModel,
                    format!("llama-server exited during startup ({reason})"),
                ));
            }

            let response = block_on(async {
                self.client
                    .get(&health_url)
                    .bearer_auth(&self.api_key)
                    .timeout(Duration::from_millis(500))
                    .send()
                    .await
            });

            if let Ok(resp) = response {
                let status = resp.status();
                if status.is_success() {
                    return Ok(());
                }
                if status != StatusCode::SERVICE_UNAVAILABLE {
                    let body = block_on(async { resp.text().await }).unwrap_or_default();
                    return Err(ModelError::new(
                        ModelErrorCode::InferenceFailed,
                        format!("llama-server health check returned HTTP {status}: {body}"),
                    ));
                }
            }

            if Instant::now() >= deadline {
                self.kill_now();
                return Err(ModelError::new(
                    ModelErrorCode::Timeout,
                    format!(
                        "llama-server did not become healthy within {} ms",
                        timeout.as_millis()
                    ),
                ));
            }
            thread::sleep(Duration::from_millis(HEALTH_POLL_INTERVAL_MS));
        }
    }

    fn check_exited(&self) -> Option<String> {
        let Ok(mut guard) = self.process.lock() else {
            self.healthy.store(false, Ordering::Release);
            return Some("process handle unavailable".to_owned());
        };
        if guard.is_alive() {
            return None;
        }
        self.healthy.store(false, Ordering::Release);
        Some(
            guard
                .exit_summary()
                .unwrap_or_else(|| "process exited unexpectedly".to_owned()),
        )
    }

    fn is_healthy(&self) -> bool {
        if !self.healthy.load(Ordering::Acquire) {
            return false;
        }
        self.check_exited().is_none()
    }

    fn ensure_alive(&self) -> Result<(), ModelError> {
        if let Some(reason) = self.check_exited() {
            return Err(ModelError::new(
                ModelErrorCode::InferenceFailed,
                format!("llama-server process crashed ({reason})"),
            ));
        }
        if !self.healthy.load(Ordering::Acquire) {
            return Err(ModelError::new(
                ModelErrorCode::InferenceFailed,
                "llama-server session is no longer healthy",
            ));
        }
        Ok(())
    }

    async fn post(&self, endpoint: &str, body: &Value) -> Result<reqwest::Response, ModelError> {
        self.ensure_alive()?;
        let response = self
            .client
            .post(format!("{}/{endpoint}", self.base_url))
            .bearer_auth(&self.api_key)
            .header("content-type", "application/json")
            .body(serde_json::to_vec(body).map_err(|error| {
                ModelError::new(ModelErrorCode::InvalidInput, error.to_string())
            })?)
            .send()
            .await
            .map_err(|error| self.map_transport_error(endpoint, &error))?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(map_http_error(endpoint, status, &body));
        }
        Ok(response)
    }

    fn map_transport_error(&self, context: &str, error: &reqwest::Error) -> ModelError {
        if error.is_timeout() {
            return ModelError::new(
                ModelErrorCode::Timeout,
                format!("llama-server {context} timed out"),
            );
        }
        if let Some(reason) = self.check_exited() {
            return ModelError::new(
                ModelErrorCode::InferenceFailed,
                format!("llama-server crashed during {context} ({reason})"),
            );
        }
        ModelError::new(
            ModelErrorCode::InferenceFailed,
            format!("llama-server {context} failed: {error}"),
        )
    }

    fn kill_now(&self) {
        self.healthy.store(false, Ordering::Release);
        if let Ok(mut guard) = self.process.lock() {
            guard.kill();
        }
    }
}

impl Drop for ManagedLlamaSidecar {
    fn drop(&mut self) {
        self.kill_now();
    }
}

fn is_context_overflow_error(status: StatusCode, body: &str) -> bool {
    if status != StatusCode::BAD_REQUEST && status != StatusCode::PAYLOAD_TOO_LARGE {
        return false;
    }
    let lower = body.to_ascii_lowercase();
    lower.contains("exceed_context_size")
        || lower.contains("context size")
        || lower.contains("context length")
        || lower.contains("prompt is too long")
        || lower.contains("too many tokens")
}

fn map_http_error(context: &str, status: StatusCode, body: &str) -> ModelError {
    if is_context_overflow_error(status, body) {
        return ModelError::new(
            ModelErrorCode::ContextOverflow,
            format!("input exceeds model context window: {body}"),
        );
    }
    ModelError::new(
        ModelErrorCode::InferenceFailed,
        format!("llama-server {context} returned HTTP {status}: {body}"),
    )
}

const fn role_str(role: TextChatRole) -> &'static str {
    match role {
        TextChatRole::System => "system",
        TextChatRole::User => "user",
        TextChatRole::Assistant => "assistant",
    }
}

fn build_chat_request_body(request: &TextGenerateRequest) -> Result<Value, ModelError> {
    let TextGenerateMode::Chat { messages } = &request.mode else {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "expected chat generation mode",
        ));
    };

    let msg_json: Vec<Value> = messages
        .iter()
        .map(|msg| {
            json!({
                "role": role_str(msg.role),
                "content": msg.content,
            })
        })
        .collect();

    let mut body = json!({
        "messages": msg_json,
        "stream": true,
        "stream_options": { "include_usage": true },
    });

    let obj = body.as_object_mut().ok_or_else(|| {
        ModelError::new(
            ModelErrorCode::InferenceFailed,
            "failed to build request JSON",
        )
    })?;

    if let Some(max_tokens) = request.max_tokens {
        obj.insert(
            "max_tokens".to_owned(),
            json!(max_tokens.min(MAX_TEXT_GENERATION_TOKENS)),
        );
    }
    if let Some(temp) = request.temperature {
        obj.insert("temperature".to_owned(), json!(temp));
    }
    if let Some(top_p) = request.top_p {
        obj.insert("top_p".to_owned(), json!(top_p));
    }
    if let Some(top_k) = request.top_k {
        obj.insert("top_k".to_owned(), json!(top_k));
    }
    if let Some(repeat_penalty) = request.repeat_penalty {
        obj.insert("repeat_penalty".to_owned(), json!(repeat_penalty));
    }
    if let Some(seed) = request.seed {
        obj.insert("seed".to_owned(), json!(seed));
    }
    if let Some(stop) = &request.stop
        && !stop.is_empty()
    {
        obj.insert("stop".to_owned(), json!(stop));
    }

    match &request.response_format {
        None | Some(TextResponseFormat::Text) => {}
        Some(TextResponseFormat::JsonObject) => {
            obj.insert(
                "response_format".to_owned(),
                json!({ "type": "json_object" }),
            );
        }
        Some(TextResponseFormat::JsonSchema { schema, name }) => {
            let schema_name = name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("response");
            obj.insert(
                "response_format".to_owned(),
                json!({
                    "type": "json_schema",
                    "json_schema": {
                        "name": schema_name,
                        "strict": true,
                        "schema": schema,
                    }
                }),
            );
        }
    }

    Ok(body)
}

fn build_completion_request_body(request: &TextGenerateRequest) -> Result<Value, ModelError> {
    let TextGenerateMode::Complete { prompt } = &request.mode else {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "expected complete generation mode",
        ));
    };

    let mut body = json!({
        "prompt": prompt,
        "stream": true,
    });

    let obj = body.as_object_mut().ok_or_else(|| {
        ModelError::new(
            ModelErrorCode::InferenceFailed,
            "failed to build request JSON",
        )
    })?;

    if let Some(max_tokens) = request.max_tokens {
        obj.insert(
            "n_predict".to_owned(),
            json!(max_tokens.min(MAX_TEXT_GENERATION_TOKENS)),
        );
    }
    if let Some(temp) = request.temperature {
        obj.insert("temperature".to_owned(), json!(temp));
    }
    if let Some(top_p) = request.top_p {
        obj.insert("top_p".to_owned(), json!(top_p));
    }
    if let Some(top_k) = request.top_k {
        obj.insert("top_k".to_owned(), json!(top_k));
    }
    if let Some(repeat_penalty) = request.repeat_penalty {
        obj.insert("repeat_penalty".to_owned(), json!(repeat_penalty));
    }
    if let Some(seed) = request.seed {
        obj.insert("seed".to_owned(), json!(seed));
    }
    if let Some(stop) = &request.stop
        && !stop.is_empty()
    {
        obj.insert("stop".to_owned(), json!(stop));
    }

    match &request.response_format {
        None | Some(TextResponseFormat::Text) => {}
        Some(TextResponseFormat::JsonObject) => {
            obj.insert("json_schema".to_owned(), json!({ "type": "object" }));
        }
        Some(TextResponseFormat::JsonSchema { schema, .. }) => {
            obj.insert("json_schema".to_owned(), schema.clone());
        }
    }

    Ok(body)
}

fn parse_finish_reason(raw: Option<&str>) -> Option<TextGenerateFinishReason> {
    match raw {
        Some("stop" | "eos") => Some(TextGenerateFinishReason::Stop),
        Some("length") => Some(TextGenerateFinishReason::Length),
        Some("cancelled") => Some(TextGenerateFinishReason::Cancelled),
        _ => None,
    }
}

fn parse_u32_field(value: &Value) -> Option<u32> {
    value.as_u64().and_then(|n| u32::try_from(n).ok())
}

pub struct LlamaTextSession {
    sidecar: ManagedLlamaSidecar,
    context_length: u32,
}

struct GenerationStream {
    accumulated: String,
    token_count: u32,
    prompt_tokens: u32,
    completion_tokens: u32,
    finish_reason: Option<TextGenerateFinishReason>,
}

impl GenerationStream {
    const fn new() -> Self {
        Self {
            accumulated: String::new(),
            token_count: 0,
            prompt_tokens: 0,
            completion_tokens: 0,
            finish_reason: None,
        }
    }

    fn apply_chat_event(
        &mut self,
        event: &Value,
        on_chunk: &mut dyn FnMut(TextGenerateChunk) -> bool,
    ) -> bool {
        if let Some(usage) = event.get("usage") {
            if let Some(pt) = usage.get("prompt_tokens").and_then(parse_u32_field) {
                self.prompt_tokens = pt;
            }
            if let Some(ct) = usage.get("completion_tokens").and_then(parse_u32_field) {
                self.completion_tokens = ct;
            }
        }

        if let Some(choice) = event
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
        {
            if let Some(reason) = choice
                .get("finish_reason")
                .and_then(Value::as_str)
                .and_then(|r| parse_finish_reason(Some(r)))
            {
                self.finish_reason = Some(reason);
            }

            if let Some(delta) = choice
                .get("delta")
                .and_then(|d| d.get("content"))
                .and_then(Value::as_str)
                && !delta.is_empty()
            {
                self.accumulated.push_str(delta);
                self.token_count = self.token_count.saturating_add(1);
                return on_chunk(TextGenerateChunk {
                    delta: delta.to_owned(),
                    token_count: self.token_count,
                });
            }
        }
        true
    }
}

// Called from a blocking worker. Dropping the losing HTTP future interrupts
// this request even while waiting for response headers or the first token.
fn run_cancellable<T>(
    cancel: &RequestCancellation,
    operation: impl Future<Output = Result<T, ModelError>>,
) -> Result<T, ModelError> {
    block_on(async {
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err(ModelError::new(ModelErrorCode::Cancelled, "llama-server request cancelled")),
            result = operation => result,
        }
    })
}

impl GenerationStream {
    fn apply_completion_event(
        &mut self,
        event: &Value,
        on_chunk: &mut dyn FnMut(TextGenerateChunk) -> bool,
    ) -> bool {
        if let Some(pt) = event.get("tokens_evaluated").and_then(parse_u32_field) {
            self.prompt_tokens = pt;
        }
        if let Some(ct) = event.get("tokens_predicted").and_then(parse_u32_field) {
            self.completion_tokens = ct;
        }
        if event["stop"] == true {
            self.finish_reason = Some(
                if event["stopped_limit"] == true || event["stop_type"] == "limit" {
                    TextGenerateFinishReason::Length
                } else {
                    TextGenerateFinishReason::Stop
                },
            );
        }
        if let Some(delta) = event.get("content").and_then(Value::as_str)
            && !delta.is_empty()
        {
            self.accumulated.push_str(delta);
            self.token_count = self.token_count.saturating_add(1);
            return on_chunk(TextGenerateChunk {
                delta: delta.to_owned(),
                token_count: self.token_count,
            });
        }
        true
    }

    fn apply_line(
        &mut self,
        line: &[u8],
        chat: bool,
        on_chunk: &mut dyn FnMut(TextGenerateChunk) -> bool,
    ) -> Result<bool, ModelError> {
        let line = line.trim_ascii();
        if line
            .strip_prefix(b"event:")
            .is_some_and(|kind| kind.trim_ascii() == b"error")
        {
            return Err(ModelError::new(
                ModelErrorCode::InferenceFailed,
                "llama-server reported an SSE error",
            ));
        }
        let Some(payload) = line.strip_prefix(b"data:").map(<[u8]>::trim_ascii) else {
            return Ok(false);
        };
        if chat && payload == b"[DONE]" {
            self.finish_reason
                .get_or_insert(TextGenerateFinishReason::Stop);
            return Ok(true);
        }
        let event: Value = serde_json::from_slice(payload).map_err(|error| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                format!("malformed SSE JSON from llama-server: {error}"),
            )
        })?;
        if let Some(error) = event
            .get("error")
            .filter(|value| !value.is_null())
            .or_else(|| (event["type"] == "error").then_some(&event))
        {
            let status = error
                .get("code")
                .and_then(Value::as_u64)
                .and_then(|n| u16::try_from(n).ok())
                .and_then(|code| StatusCode::from_u16(code).ok())
                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            return Err(map_http_error(
                "generation stream",
                status,
                &error.to_string(),
            ));
        }
        let keep_going = if chat {
            self.apply_chat_event(&event, on_chunk)
        } else {
            self.apply_completion_event(&event, on_chunk)
        };
        if !keep_going {
            return Err(ModelError::new(
                ModelErrorCode::Cancelled,
                "text generation cancelled",
            ));
        }
        // Chat can send a usage-only frame after finish_reason.
        Ok(!chat && self.finish_reason.is_some())
    }

    fn finish(self) -> Result<TextGenerateResult, ModelError> {
        let finish_reason = self.finish_reason.ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                "llama-server stream ended before a completion marker",
            )
        })?;
        Ok(TextGenerateResult {
            text: self.accumulated,
            finish_reason,
            usage: TextGenerateUsage {
                prompt_tokens: self.prompt_tokens,
                completion_tokens: if self.completion_tokens == 0 {
                    self.token_count
                } else {
                    self.completion_tokens
                },
            },
        })
    }
}

impl LlamaTextSession {
    // The callback stays on the blocking worker that drives this future via block_on.
    #[allow(clippy::future_not_send)]
    async fn stream(
        &self,
        request: &TextGenerateRequest,
        on_chunk: &mut dyn FnMut(TextGenerateChunk) -> bool,
    ) -> Result<TextGenerateResult, ModelError> {
        let (endpoint, body, chat) = match &request.mode {
            TextGenerateMode::Chat { .. } => (
                "v1/chat/completions",
                build_chat_request_body(request)?,
                true,
            ),
            TextGenerateMode::Complete { .. } => {
                ("completion", build_completion_request_body(request)?, false)
            }
        };
        let mut response = self.sidecar.post(endpoint, &body).await?;
        let mut state = GenerationStream::new();
        let mut line = Vec::new();
        while let Some(bytes) = response.chunk().await.map_err(|error| {
            self.sidecar
                .map_transport_error("generation stream", &error)
        })? {
            for part in bytes.split_inclusive(|&b| b == b'\n') {
                line.extend_from_slice(part);
                if line.ends_with(b"\n") {
                    if state.apply_line(&line, chat, on_chunk)? {
                        return state.finish();
                    }
                    line.clear();
                }
            }
        }
        if !line.is_empty() {
            state.apply_line(&line, chat, on_chunk)?;
        }
        self.sidecar.ensure_alive()?;
        state.finish()
    }
}

impl TextGenerationSession for LlamaTextSession {
    fn context_length(&self) -> u32 {
        self.context_length
    }

    fn is_healthy(&self) -> bool {
        self.sidecar.is_healthy()
    }

    fn count_tokens(&self, text: &str) -> Result<u32, ModelError> {
        let payload = json!({ "content": text, "add_special": false });
        let body = block_on(async {
            self.sidecar
                .post("tokenize", &payload)
                .await?
                .text()
                .await
                .map_err(|error| self.sidecar.map_transport_error("tokenize read", &error))
        })?;
        let parsed: Value = serde_json::from_str(&body).map_err(|error| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                format!("invalid tokenize response JSON: {error}"),
            )
        })?;
        let count = parsed
            .get("tokens")
            .and_then(Value::as_array)
            .map(Vec::len)
            .ok_or_else(|| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    "tokenize response missing 'tokens' array",
                )
            })?;
        u32::try_from(count).map_err(|_| {
            ModelError::new(
                ModelErrorCode::PayloadTooLarge,
                "token count exceeds u32 range",
            )
        })
    }

    fn generate(
        &self,
        request: &TextGenerateRequest,
        on_chunk: &mut dyn FnMut(TextGenerateChunk) -> bool,
    ) -> Result<TextGenerateResult, ModelError> {
        block_on(self.stream(request, on_chunk))
    }

    fn generate_cancellable(
        &self,
        request: &TextGenerateRequest,
        on_chunk: &mut dyn FnMut(TextGenerateChunk) -> bool,
        cancel: &RequestCancellation,
    ) -> Result<TextGenerateResult, ModelError> {
        run_cancellable(cancel, self.stream(request, on_chunk))
    }
}

pub struct LlamaEmbeddingSession {
    sidecar: ManagedLlamaSidecar,
    dimensions: usize,
}

impl LlamaEmbeddingSession {
    async fn fetch_embeddings(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, ModelError> {
        let body = self
            .sidecar
            .post("v1/embeddings", &json!({ "input": texts }))
            .await?
            .text()
            .await
            .map_err(|error| self.sidecar.map_transport_error("embeddings read", &error))?;
        let parsed: Value = serde_json::from_str(&body).map_err(|error| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                format!("invalid embeddings response JSON: {error}"),
            )
        })?;
        let data = parsed
            .get("data")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    "embeddings response missing 'data' array",
                )
            })?;

        if data.len() != texts.len() {
            return Err(ModelError::new(
                ModelErrorCode::InferenceFailed,
                format!(
                    "embeddings batch size mismatch: expected {}, got {}",
                    texts.len(),
                    data.len()
                ),
            ));
        }

        let mut indexed: Vec<(usize, Vec<f32>)> = Vec::with_capacity(data.len());
        for (fallback_idx, item) in data.iter().enumerate() {
            let idx = item
                .get("index")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(fallback_idx);
            let raw_vec = item
                .get("embedding")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    ModelError::new(
                        ModelErrorCode::InferenceFailed,
                        "embedding item missing 'embedding' array",
                    )
                })?;
            let mut vec = Vec::with_capacity(raw_vec.len());
            for elem in raw_vec {
                let Some(val) = elem.as_f64() else {
                    return Err(ModelError::new(
                        ModelErrorCode::InferenceFailed,
                        "embedding vector contains non-numeric element",
                    ));
                };
                #[allow(clippy::cast_possible_truncation)]
                vec.push(val as f32);
            }
            indexed.push((idx, vec));
        }
        indexed.sort_by_key(|(idx, _)| *idx);
        Ok(indexed.into_iter().map(|(_, vec)| vec).collect())
    }
}

impl EmbeddingSession for LlamaEmbeddingSession {
    fn dimensions(&self) -> usize {
        self.dimensions
    }

    fn is_healthy(&self) -> bool {
        self.sidecar.is_healthy()
    }

    fn embed(&self, request: &EmbedRequest) -> Result<TensorData, ModelError> {
        self.embed_cancellable(request, &RequestCancellation::default())
    }

    fn embed_cancellable(
        &self,
        request: &EmbedRequest,
        cancel: &RequestCancellation,
    ) -> Result<TensorData, ModelError> {
        cancel.check()?;
        if request.texts.is_empty() {
            return pack_embeddings_tensor(Vec::new(), self.dimensions, request.normalize);
        }
        let vectors = run_cancellable(cancel, self.fetch_embeddings(&request.texts))?;
        cancel.check()?;
        pack_embeddings_tensor(vectors, self.dimensions, request.normalize)
    }
}

pub struct LlamaCppBackend {
    spawner: Arc<dyn LlamaProcessSpawner>,
    startup_timeout: Duration,
}

impl LlamaCppBackend {
    #[must_use]
    pub fn from_path(path: PathBuf) -> Self {
        Self::with_spawner(
            Arc::new(CommandLlamaSpawner {
                binary: path,
                devices: OnceLock::new(),
            }),
            Duration::from_millis(DEFAULT_STARTUP_TIMEOUT_MS),
        )
    }

    pub(crate) fn probe(&self) -> Result<Vec<ExecutionProvider>, ModelError> {
        self.spawner.probe()
    }

    fn start(
        &self,
        mut spec: LlamaServerSpawnSpec,
        provider: Option<ExecutionProvider>,
    ) -> Result<ManagedLlamaSidecar, ModelError> {
        if spec.gpu_layers.is_some_and(|layers| layers > 0) {
            spec.device = self.spawner.preferred_device(provider);
        }
        let launch = |spec: &LlamaServerSpawnSpec| {
            ManagedLlamaSidecar::start(self.spawner.as_ref(), spec, self.startup_timeout)
        };
        match launch(&spec) {
            Err(error)
                if spec.gpu_layers.is_some_and(|layers| layers > 0)
                    && matches!(
                        error.code,
                        ModelErrorCode::InvalidModel
                            | ModelErrorCode::InferenceFailed
                            | ModelErrorCode::Timeout
                    ) =>
            {
                spec.gpu_layers = Some(0);
                spec.device = None;
                spec.port = allocate_loopback_port()?;
                spec.api_key = generate_api_key();
                launch(&spec)
            }
            result => result,
        }
    }

    #[must_use]
    pub fn with_spawner(spawner: Arc<dyn LlamaProcessSpawner>, startup_timeout: Duration) -> Self {
        Self {
            spawner,
            startup_timeout,
        }
    }
}

fn resolve_gpu_layers(provider: Option<ExecutionProvider>, explicit: Option<u32>) -> u32 {
    if provider == Some(ExecutionProvider::Cpu) {
        0
    } else {
        explicit.unwrap_or(DEFAULT_GPU_LAYERS)
    }
}

impl ModelBackend for LlamaCppBackend {
    fn name(&self) -> &'static str {
        "llama.cpp"
    }

    fn is_available(&self) -> bool {
        self.probe().is_ok()
    }

    fn supported_formats(&self) -> &'static [ModelFormat] {
        &[ModelFormat::Gguf]
    }

    fn supported_capabilities(&self) -> &'static [ModelCapability] {
        &[ModelCapability::TextGeneration, ModelCapability::Embedding]
    }

    fn supported_providers(&self) -> Vec<ExecutionProvider> {
        self.probe().unwrap_or_default()
    }

    fn open_text_session(
        &self,
        files: &ResolvedModelFiles,
        options: &TextSessionOptions,
    ) -> Result<Box<dyn TextGenerationSession>, ModelError> {
        let probed_ctx = probe_gguf_header(&files.entry_path)
            .ok()
            .and_then(|summary| summary.context_length);
        let context_length = options
            .context_length
            .or(probed_ctx)
            .unwrap_or(DEFAULT_CONTEXT_LENGTH);

        let port = allocate_loopback_port()?;
        let spec = LlamaServerSpawnSpec {
            model_path: files.entry_path.clone(),
            host: "127.0.0.1".to_owned(),
            port,
            api_key: generate_api_key(),
            context_length: Some(context_length),
            gpu_layers: Some(resolve_gpu_layers(options.provider, options.gpu_layers)),
            device: None,
            threads: options.threads,
            embedding: false,
        };

        let sidecar = self.start(spec, options.provider)?;
        Ok(Box::new(LlamaTextSession {
            sidecar,
            context_length,
        }))
    }

    fn open_embedding_session(
        &self,
        files: &ResolvedModelFiles,
        options: &EmbeddingSessionOptions,
    ) -> Result<Box<dyn EmbeddingSession>, ModelError> {
        let probed_dims = probe_gguf_header(&files.entry_path)
            .ok()
            .and_then(|summary| summary.embedding_length)
            .and_then(|v| usize::try_from(v).ok());

        let port = allocate_loopback_port()?;
        let spec = LlamaServerSpawnSpec {
            model_path: files.entry_path.clone(),
            host: "127.0.0.1".to_owned(),
            port,
            api_key: generate_api_key(),
            context_length: None,
            gpu_layers: Some(resolve_gpu_layers(options.provider, None)),
            device: None,
            threads: options.threads,
            embedding: true,
        };

        let sidecar = self.start(spec, options.provider)?;

        let mut session = LlamaEmbeddingSession {
            sidecar,
            dimensions: probed_dims.unwrap_or(0),
        };

        if session.dimensions == 0 {
            let probe = block_on(session.fetch_embeddings(&[String::from(" ")]))?;
            session.dimensions = probe.first().map_or(0, Vec::len);
        }

        Ok(Box::new(session))
    }
}
