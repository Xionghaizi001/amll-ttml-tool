use std::{
    env,
    ffi::OsString,
    io::{BufRead, BufReader, Read},
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use reqwest::{StatusCode, blocking::Client};
use serde_json::{Value, json};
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
};

const DEFAULT_STARTUP_TIMEOUT_MS: u64 = 120_000;
const HEALTH_POLL_INTERVAL_MS: u64 = 50;
const MAX_STDERR_TAIL_BYTES: usize = 4 * 1024;
const MAX_TEXT_GENERATION_TOKENS: u32 = 32_768;
const DEFAULT_CONTEXT_LENGTH: u32 = 4096;
const DEFAULT_GPU_LAYERS: u32 = 99;
const LLAMA_SERVER_ENV_VAR: &str = "AMLL_LLAMA_SERVER_PATH";

#[derive(Debug, Clone)]
pub struct LlamaServerSpawnSpec {
    pub model_path: PathBuf,
    pub host: String,
    pub port: u16,
    pub api_key: String,
    pub context_length: Option<u32>,
    pub gpu_layers: Option<u32>,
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

    /// Spawns a `llama-server` process configured by `spec`.
    ///
    /// # Errors
    /// Returns `ModelError` if the binary is missing or fails to launch.
    fn spawn(
        &self,
        spec: &LlamaServerSpawnSpec,
    ) -> Result<Box<dyn LlamaServerProcess>, ModelError>;
}

struct ChildLlamaProcess {
    child: Child,
    stderr_tail: Arc<Mutex<String>>,
    exit_note: Option<String>,
}

impl ChildLlamaProcess {
    fn spawn_from_command(mut cmd: Command) -> Result<Self, ModelError> {
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|error| {
            ModelError::new(
                ModelErrorCode::UnsupportedPlatform,
                format!("failed to spawn llama-server: {error}"),
            )
        })?;

        let stderr_tail = Arc::new(Mutex::new(String::new()));
        if let Some(stderr) = child.stderr.take() {
            let tail = Arc::clone(&stderr_tail);
            let _ = thread::Builder::new()
                .name("llama-stderr-drain".into())
                .spawn(move || drain_stderr(stderr, &tail));
        }

        Ok(Self {
            child,
            stderr_tail,
            exit_note: None,
        })
    }

    fn stderr_snippet(&self) -> String {
        self.stderr_tail
            .lock()
            .map_or_default(|guard| guard.trim().to_owned())
    }
}

fn drain_stderr<R: Read>(mut reader: R, tail: &Mutex<String>) {
    let mut buf = [0_u8; 1024];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let text = String::from_utf8_lossy(&buf[..n]);
                if let Ok(mut guard) = tail.lock() {
                    guard.push_str(&text);
                    if guard.len() > MAX_STDERR_TAIL_BYTES {
                        let drop_bytes = guard.len() - MAX_STDERR_TAIL_BYTES;
                        let mut cut = drop_bytes;
                        while !guard.is_char_boundary(cut) && cut < guard.len() {
                            cut += 1;
                        }
                        guard.drain(..cut);
                    }
                }
            }
        }
    }
}

impl LlamaServerProcess for ChildLlamaProcess {
    fn is_alive(&mut self) -> bool {
        if self.exit_note.is_some() {
            return false;
        }
        match self.child.try_wait() {
            Ok(None) => true,
            Ok(Some(status)) => {
                let stderr = self.stderr_snippet();
                self.exit_note = Some(if stderr.is_empty() {
                    format!("exited with {status}")
                } else {
                    format!("exited with {status}: {stderr}")
                });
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
        OsString::from("--api-key"),
        OsString::from(&spec.api_key),
    ];

    if let Some(ctx) = spec.context_length.filter(|&value| value > 0) {
        args.push(OsString::from("--ctx-size"));
        args.push(OsString::from(ctx.to_string()));
    }
    if let Some(gpu_layers) = spec.gpu_layers {
        args.push(OsString::from("--n-gpu-layers"));
        args.push(OsString::from(gpu_layers.to_string()));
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

#[cfg(target_os = "windows")]
const LLAMA_SERVER_BIN_NAMES: &[&str] = &["llama-server.exe", "llama-server"];
#[cfg(not(target_os = "windows"))]
const LLAMA_SERVER_BIN_NAMES: &[&str] = &["llama-server"];

fn resolve_llama_server_binary(explicit_path: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = explicit_path
        && path.is_file()
    {
        return Some(path.to_path_buf());
    }

    if let Some(env_path) = env::var_os(LLAMA_SERVER_ENV_VAR) {
        let candidate = PathBuf::from(env_path);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    if let Ok(exe) = env::current_exe()
        && let Some(dir) = exe.parent()
    {
        for name in LLAMA_SERVER_BIN_NAMES {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            for name in LLAMA_SERVER_BIN_NAMES {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    None
}

pub struct CommandLlamaSpawner {
    explicit_binary: Option<PathBuf>,
}

impl CommandLlamaSpawner {
    #[must_use]
    pub const fn new(explicit_binary: Option<PathBuf>) -> Self {
        Self { explicit_binary }
    }
}

impl LlamaProcessSpawner for CommandLlamaSpawner {
    fn is_available(&self) -> bool {
        resolve_llama_server_binary(self.explicit_binary.as_deref()).is_some()
    }

    fn spawn(
        &self,
        spec: &LlamaServerSpawnSpec,
    ) -> Result<Box<dyn LlamaServerProcess>, ModelError> {
        let binary = resolve_llama_server_binary(self.explicit_binary.as_deref()).ok_or_else(
            || {
                ModelError::new(
                    ModelErrorCode::UnsupportedPlatform,
                    format!(
                        "llama-server executable not found; install llama.cpp or set {LLAMA_SERVER_ENV_VAR}"
                    ),
                )
            },
        )?;

        let mut cmd = Command::new(binary);
        cmd.args(build_llama_server_args(spec));
        cmd.env("LLAMA_API_KEY", &spec.api_key);
        let child = ChildLlamaProcess::spawn_from_command(cmd)?;
        Ok(Box::new(child))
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
        .connect_timeout(Duration::from_secs(5))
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

            let response = self
                .client
                .get(&health_url)
                .bearer_auth(&self.api_key)
                .timeout(Duration::from_millis(500))
                .send();

            if let Ok(resp) = response {
                let status = resp.status();
                if status.is_success() {
                    return Ok(());
                }
                if status != StatusCode::SERVICE_UNAVAILABLE {
                    let body = resp.text().unwrap_or_default();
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

    fn map_transport_error(&self, context: &str, error: &impl std::fmt::Display) -> ModelError {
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
        ModelError::new(ModelErrorCode::InferenceFailed, "failed to build request JSON")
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
        ModelError::new(ModelErrorCode::InferenceFailed, "failed to build request JSON")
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

struct ChatStreamState {
    accumulated: String,
    token_count: u32,
    prompt_tokens: u32,
    completion_tokens: u32,
    finish_reason: TextGenerateFinishReason,
}

impl ChatStreamState {
    const fn new() -> Self {
        Self {
            accumulated: String::new(),
            token_count: 0,
            prompt_tokens: 0,
            completion_tokens: 0,
            finish_reason: TextGenerateFinishReason::Stop,
        }
    }

    fn apply_event(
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
                self.finish_reason = reason;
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

impl LlamaTextSession {
    fn stream_chat(
        &self,
        request: &TextGenerateRequest,
        on_chunk: &mut dyn FnMut(TextGenerateChunk) -> bool,
    ) -> Result<TextGenerateResult, ModelError> {
        let body = build_chat_request_body(request)?;
        let url = format!("{}/v1/chat/completions", self.sidecar.base_url);
        let response = self
            .sidecar
            .client
            .post(&url)
            .bearer_auth(&self.sidecar.api_key)
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&body).map_err(|error| {
                ModelError::new(ModelErrorCode::InvalidInput, error.to_string())
            })?)
            .send()
            .map_err(|error| self.sidecar.map_transport_error("chat completion", &error))?;

        let status = response.status();
        if !status.is_success() {
            let err_body = response.text().unwrap_or_default();
            return Err(map_http_error("chat completion", status, &err_body));
        }

        let mut reader = BufReader::new(response);
        let mut line = String::new();
        let mut state = ChatStreamState::new();

        loop {
            line.clear();
            let bytes_read = reader
                .read_line(&mut line)
                .map_err(|error| self.sidecar.map_transport_error("chat stream", &error))?;
            if bytes_read == 0 {
                if let Some(reason) = self.sidecar.check_exited() {
                    return Err(ModelError::new(
                        ModelErrorCode::InferenceFailed,
                        format!("llama-server crashed mid-stream ({reason})"),
                    ));
                }
                break;
            }

            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with(':') {
                continue;
            }
            let Some(payload) = trimmed.strip_prefix("data:").map(str::trim) else {
                continue;
            };
            if payload == "[DONE]" {
                break;
            }

            let event: Value = serde_json::from_str(payload).map_err(|error| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("malformed SSE JSON from llama-server: {error}"),
                )
            })?;

            if !state.apply_event(&event, on_chunk) {
                drop(reader);
                return Err(ModelError::new(
                    ModelErrorCode::Cancelled,
                    "text generation cancelled",
                ));
            }
        }

        if state.completion_tokens == 0 {
            state.completion_tokens = state.token_count;
        }

        Ok(TextGenerateResult {
            text: state.accumulated,
            finish_reason: state.finish_reason,
            usage: TextGenerateUsage {
                prompt_tokens: state.prompt_tokens,
                completion_tokens: state.completion_tokens,
            },
        })
    }

    fn stream_completion(
        &self,
        request: &TextGenerateRequest,
        on_chunk: &mut dyn FnMut(TextGenerateChunk) -> bool,
    ) -> Result<TextGenerateResult, ModelError> {
        let body = build_completion_request_body(request)?;
        let url = format!("{}/completion", self.sidecar.base_url);
        let response = self
            .sidecar
            .client
            .post(&url)
            .bearer_auth(&self.sidecar.api_key)
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&body).map_err(|error| {
                ModelError::new(ModelErrorCode::InvalidInput, error.to_string())
            })?)
            .send()
            .map_err(|error| self.sidecar.map_transport_error("text completion", &error))?;

        let status = response.status();
        if !status.is_success() {
            let err_body = response.text().unwrap_or_default();
            return Err(map_http_error("text completion", status, &err_body));
        }

        let mut reader = BufReader::new(response);
        let mut line = String::new();
        let mut accumulated = String::new();
        let mut token_count: u32 = 0;
        let mut prompt_tokens: u32 = 0;
        let mut completion_tokens: u32 = 0;
        let mut finish_reason = TextGenerateFinishReason::Stop;

        loop {
            line.clear();
            let bytes_read = reader
                .read_line(&mut line)
                .map_err(|error| self.sidecar.map_transport_error("completion stream", &error))?;
            if bytes_read == 0 {
                if let Some(reason) = self.sidecar.check_exited() {
                    return Err(ModelError::new(
                        ModelErrorCode::InferenceFailed,
                        format!("llama-server crashed mid-stream ({reason})"),
                    ));
                }
                break;
            }

            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with(':') {
                continue;
            }
            let Some(payload) = trimmed.strip_prefix("data:").map(str::trim) else {
                continue;
            };
            if payload == "[DONE]" {
                break;
            }

            let event: Value = serde_json::from_str(payload).map_err(|error| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("malformed SSE JSON from llama-server: {error}"),
                )
            })?;

            if let Some(delta) = event.get("content").and_then(Value::as_str)
                && !delta.is_empty()
            {
                accumulated.push_str(delta);
                token_count = token_count.saturating_add(1);
                let keep_going = on_chunk(TextGenerateChunk {
                    delta: delta.to_owned(),
                    token_count,
                });
                if !keep_going {
                    drop(reader);
                    return Err(ModelError::new(
                        ModelErrorCode::Cancelled,
                        "text generation cancelled",
                    ));
                }
            }

            if let Some(pt) = event.get("tokens_evaluated").and_then(parse_u32_field) {
                prompt_tokens = pt;
            }
            if let Some(ct) = event.get("tokens_predicted").and_then(parse_u32_field) {
                completion_tokens = ct;
            }
            if event
                .get("stopped_limit")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                finish_reason = TextGenerateFinishReason::Length;
            }
            if event.get("stop").and_then(Value::as_bool).unwrap_or(false) {
                break;
            }
        }

        if completion_tokens == 0 {
            completion_tokens = token_count;
        }

        Ok(TextGenerateResult {
            text: accumulated,
            finish_reason,
            usage: TextGenerateUsage {
                prompt_tokens,
                completion_tokens,
            },
        })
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
        self.sidecar.ensure_alive()?;
        let url = format!("{}/tokenize", self.sidecar.base_url);
        let payload = json!({
            "content": text,
            "add_special": false,
        });
        let response = self
            .sidecar
            .client
            .post(&url)
            .bearer_auth(&self.sidecar.api_key)
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&payload).map_err(|error| {
                ModelError::new(ModelErrorCode::InvalidInput, error.to_string())
            })?)
            .send()
            .map_err(|error| self.sidecar.map_transport_error("tokenize", &error))?;

        let status = response.status();
        let body = response
            .text()
            .map_err(|error| self.sidecar.map_transport_error("tokenize read", &error))?;
        if !status.is_success() {
            return Err(map_http_error("tokenize", status, &body));
        }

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
        self.sidecar.ensure_alive()?;
        match &request.mode {
            TextGenerateMode::Chat { .. } => self.stream_chat(request, on_chunk),
            TextGenerateMode::Complete { .. } => self.stream_completion(request, on_chunk),
        }
    }
}

pub struct LlamaEmbeddingSession {
    sidecar: ManagedLlamaSidecar,
    dimensions: usize,
}

impl LlamaEmbeddingSession {
    fn fetch_embeddings(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, ModelError> {
        self.sidecar.ensure_alive()?;
        let url = format!("{}/v1/embeddings", self.sidecar.base_url);
        let payload = json!({
            "input": texts,
        });
        let response = self
            .sidecar
            .client
            .post(&url)
            .bearer_auth(&self.sidecar.api_key)
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&payload).map_err(|error| {
                ModelError::new(ModelErrorCode::InvalidInput, error.to_string())
            })?)
            .send()
            .map_err(|error| self.sidecar.map_transport_error("embeddings", &error))?;

        let status = response.status();
        let body = response
            .text()
            .map_err(|error| self.sidecar.map_transport_error("embeddings read", &error))?;
        if !status.is_success() {
            return Err(map_http_error("embeddings", status, &body));
        }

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
        if request.texts.is_empty() {
            return pack_embeddings_tensor(Vec::new(), self.dimensions, request.normalize);
        }
        let vectors = self.fetch_embeddings(&request.texts)?;
        pack_embeddings_tensor(vectors, self.dimensions, request.normalize)
    }
}

pub struct LlamaCppBackend {
    spawner: Arc<dyn LlamaProcessSpawner>,
    startup_timeout: Duration,
}

impl Default for LlamaCppBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl LlamaCppBackend {
    #[must_use]
    pub fn new() -> Self {
        Self {
            spawner: Arc::new(CommandLlamaSpawner::new(None)),
            startup_timeout: Duration::from_millis(DEFAULT_STARTUP_TIMEOUT_MS),
        }
    }

    #[must_use]
    pub fn with_spawner(spawner: Arc<dyn LlamaProcessSpawner>, startup_timeout: Duration) -> Self {
        Self {
            spawner,
            startup_timeout,
        }
    }

    #[must_use]
    pub fn is_available(&self) -> bool {
        self.spawner.is_available()
    }
}

fn resolve_gpu_layers(provider: Option<ExecutionProvider>, explicit: Option<u32>) -> u32 {
    if let Some(layers) = explicit {
        return layers;
    }
    match provider.unwrap_or(ExecutionProvider::Auto) {
        ExecutionProvider::Cpu => 0,
        ExecutionProvider::Auto
        | ExecutionProvider::Cuda
        | ExecutionProvider::Vulkan
        | ExecutionProvider::CoreMl
        | ExecutionProvider::DirectMl => DEFAULT_GPU_LAYERS,
    }
}

impl ModelBackend for LlamaCppBackend {
    fn name(&self) -> &'static str {
        "llama.cpp"
    }

    fn supported_formats(&self) -> &'static [ModelFormat] {
        &[ModelFormat::Gguf]
    }

    fn supported_capabilities(&self) -> &'static [ModelCapability] {
        &[ModelCapability::TextGeneration, ModelCapability::Embedding]
    }

    fn supported_providers(&self) -> Vec<ExecutionProvider> {
        vec![
            #[cfg(target_os = "macos")]
            ExecutionProvider::CoreMl,
            #[cfg(target_os = "windows")]
            ExecutionProvider::Vulkan,
            ExecutionProvider::Cpu,
        ]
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
            threads: options.threads,
            embedding: false,
        };

        let sidecar = ManagedLlamaSidecar::start(
            self.spawner.as_ref(),
            &spec,
            self.startup_timeout,
        )?;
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
            threads: options.threads,
            embedding: true,
        };

        let sidecar = ManagedLlamaSidecar::start(
            self.spawner.as_ref(),
            &spec,
            self.startup_timeout,
        )?;

        let mut session = LlamaEmbeddingSession {
            sidecar,
            dimensions: probed_dims.unwrap_or(0),
        };

        if session.dimensions == 0 {
            let probe = session.fetch_embeddings(&[String::from(" ")])?;
            session.dimensions = probe.first().map_or(0, Vec::len);
        }

        Ok(Box::new(session))
    }
}
