use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    thread,
    time::Duration,
};

use serde_json::{Value, json};

use super::{
    engine::{EmbeddingSessionOptions, ResolvedModelFiles, TextSessionOptions},
    error::{ModelError, ModelErrorCode},
    inference::{
        EmbedRequest, TextChatMessage, TextChatRole, TextGenerateChunk, TextGenerateFinishReason,
        TextGenerateMode, TextGenerateRequest, TextResponseFormat,
    },
    llama_backend::{
        LlamaCppBackend, LlamaProcessSpawner, LlamaServerProcess, LlamaServerSpawnSpec,
        build_llama_server_args,
    },
    metadata::{ExecutionProvider, ModelFormat, ModelImportMode, TensorDType},
    ort_backend::OrtBackend,
    packet::{decode_tensor_packet, encode_tensor_packet},
    registry::ModelRegistry,
    session_manager::{ModelSessionManager, RequestCancellation, SessionBudget},
};

// ---------------------------------------------------------------------------
// Synthetic GGUF helper
// ---------------------------------------------------------------------------

fn push_gguf_string(buf: &mut Vec<u8>, value: &str) {
    let len = u64::try_from(value.len()).unwrap();
    buf.extend_from_slice(&len.to_le_bytes());
    buf.extend_from_slice(value.as_bytes());
}

fn build_synthetic_gguf(arch: &str, ctx_len: u32, emb_len: u32) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(b"GGUF");
    buf.extend_from_slice(&3_u32.to_le_bytes());
    buf.extend_from_slice(&0_u64.to_le_bytes());
    buf.extend_from_slice(&3_u64.to_le_bytes());

    push_gguf_string(&mut buf, "general.architecture");
    buf.extend_from_slice(&8_u32.to_le_bytes());
    push_gguf_string(&mut buf, arch);

    push_gguf_string(&mut buf, &format!("{arch}.context_length"));
    buf.extend_from_slice(&4_u32.to_le_bytes());
    buf.extend_from_slice(&ctx_len.to_le_bytes());

    push_gguf_string(&mut buf, &format!("{arch}.embedding_length"));
    buf.extend_from_slice(&4_u32.to_le_bytes());
    buf.extend_from_slice(&emb_len.to_le_bytes());
    buf
}

// ---------------------------------------------------------------------------
// Mock llama-server HTTP/SSE loopback server for integration tests
// ---------------------------------------------------------------------------

struct MockServerControl {
    alive: AtomicBool,
    killed: AtomicBool,
    health_warmup_remaining: AtomicUsize,
    recorded_chat_requests: Mutex<Vec<Value>>,
    recorded_completion_requests: Mutex<Vec<Value>>,
    spawn_count: AtomicUsize,
    simulate_slow_stream: AtomicBool,
    next_stream: Mutex<Option<&'static str>>,
    cancel_before_headers: Mutex<Option<RequestCancellation>>,
}

impl MockServerControl {
    fn new(warmup_503_count: usize) -> Self {
        Self {
            alive: AtomicBool::new(true),
            killed: AtomicBool::new(false),
            health_warmup_remaining: AtomicUsize::new(warmup_503_count),
            recorded_chat_requests: Mutex::new(Vec::new()),
            recorded_completion_requests: Mutex::new(Vec::new()),
            spawn_count: AtomicUsize::new(0),
            simulate_slow_stream: AtomicBool::new(false),
            next_stream: Mutex::new(None),
            cancel_before_headers: Mutex::new(None),
        }
    }

    fn simulate_crash(&self) {
        self.alive.store(false, Ordering::Release);
    }
}

struct MockLlamaProcess {
    control: Arc<MockServerControl>,
    shutdown: Arc<AtomicBool>,
}

impl LlamaServerProcess for MockLlamaProcess {
    fn is_alive(&mut self) -> bool {
        self.control.alive.load(Ordering::Acquire) && !self.shutdown.load(Ordering::Acquire)
    }

    fn exit_summary(&mut self) -> Option<String> {
        if self.is_alive() {
            None
        } else {
            Some("simulated crash (exit code 137)".to_owned())
        }
    }

    fn kill(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        self.control.killed.store(true, Ordering::Release);
        self.control.alive.store(false, Ordering::Release);
    }
}

impl Drop for MockLlamaProcess {
    fn drop(&mut self) {
        self.kill();
    }
}

struct MockLlamaSpawner {
    control: Arc<MockServerControl>,
}

impl LlamaProcessSpawner for MockLlamaSpawner {
    fn is_available(&self) -> bool {
        true
    }

    fn spawn(
        &self,
        spec: &LlamaServerSpawnSpec,
    ) -> Result<Box<dyn LlamaServerProcess>, ModelError> {
        self.control.spawn_count.fetch_add(1, Ordering::AcqRel);
        self.control.alive.store(true, Ordering::Release);
        self.control.killed.store(false, Ordering::Release);

        let listener = TcpListener::bind((spec.host.as_str(), spec.port)).map_err(|error| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                format!(
                    "mock llama server failed to bind port {}: {error}",
                    spec.port
                ),
            )
        })?;
        listener.set_nonblocking(true).unwrap();

        let shutdown = Arc::new(AtomicBool::new(false));
        let server_shutdown = Arc::clone(&shutdown);
        let control = Arc::clone(&self.control);
        let expected_auth = format!("Bearer {}", spec.api_key);

        thread::spawn(move || {
            while !server_shutdown.load(Ordering::Acquire) && control.alive.load(Ordering::Acquire)
            {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        handle_mock_connection(stream, &expected_auth, &control);
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(Box::new(MockLlamaProcess {
            control: Arc::clone(&self.control),
            shutdown,
        }))
    }
}

fn send_http_json(stream: &mut TcpStream, status: &str, body: &Value) {
    let payload = serde_json::to_vec(body).unwrap();
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&payload);
    let _ = stream.flush();
}

#[allow(clippy::too_many_lines)]
fn handle_mock_connection(mut stream: TcpStream, expected_auth: &str, control: &MockServerControl) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return;
    }
    let path = parts[1];

    let mut content_length: usize = 0;
    let mut auth_header = String::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, val)) = trimmed.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                content_length = val.trim().parse().unwrap_or(0);
            } else if name.eq_ignore_ascii_case("authorization") {
                auth_header = val.trim().to_owned();
            }
        }
    }

    let mut body_bytes = vec![0_u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body_bytes).is_err() {
        return;
    }

    if auth_header != expected_auth {
        send_http_json(
            &mut stream,
            "401 Unauthorized",
            &json!({ "error": "invalid api key" }),
        );
        return;
    }

    let pending_cancel = control.cancel_before_headers.lock().unwrap().take();
    if let Some(cancel) = pending_cancel {
        cancel.cancel();
        // No headers or tokens. The worker must close this connection on cancellation.
        let _ = stream.read(&mut [0]);
        return;
    }
    let next_stream = control.next_stream.lock().unwrap().take();
    if let Some(frames) = next_stream {
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{frames}"
        );
        return;
    }
    match path {
        "/health" => {
            let remaining = control.health_warmup_remaining.load(Ordering::Acquire);
            if remaining > 0 {
                control
                    .health_warmup_remaining
                    .fetch_sub(1, Ordering::AcqRel);
                send_http_json(
                    &mut stream,
                    "503 Service Unavailable",
                    &json!({ "status": "loading model" }),
                );
            } else {
                send_http_json(&mut stream, "200 OK", &json!({ "status": "ok" }));
            }
        }
        "/tokenize" => {
            let req: Value = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
            let content = req.get("content").and_then(Value::as_str).unwrap_or("");
            let tokens: Vec<usize> = content
                .split_whitespace()
                .enumerate()
                .map(|(i, _)| i + 1)
                .collect();
            send_http_json(&mut stream, "200 OK", &json!({ "tokens": tokens }));
        }
        "/v1/chat/completions" => {
            let req: Value = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
            control
                .recorded_chat_requests
                .lock()
                .unwrap()
                .push(req.clone());

            let prompt_text = req["messages"][0]["content"].as_str().unwrap_or("");
            if prompt_text.contains("OVERFLOW_CONTEXT") {
                send_http_json(
                    &mut stream,
                    "400 Bad Request",
                    &json!({ "error": { "type": "exceed_context_size_error", "message": "prompt exceeds context size" } }),
                );
                return;
            }

            let header =
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
            if stream.write_all(header.as_bytes()).is_err() {
                return;
            }

            let chunks = if req.get("response_format").is_some() {
                vec![r#"{"lines":["#, r#""hello","#, r#""world"]}"#]
            } else {
                vec!["chunk1 ", "chunk2 ", "chunk3 ", "chunk4"]
            };

            let slow = control.simulate_slow_stream.load(Ordering::Acquire);
            for (idx, part) in chunks.iter().enumerate() {
                let is_last = idx + 1 == chunks.len();
                let event = if is_last {
                    json!({
                        "choices": [{
                            "index": 0,
                            "delta": { "content": part },
                            "finish_reason": "stop"
                        }],
                        "usage": { "prompt_tokens": 12, "completion_tokens": chunks.len() }
                    })
                } else {
                    json!({
                        "choices": [{
                            "index": 0,
                            "delta": { "content": part },
                            "finish_reason": null
                        }]
                    })
                };
                let frame = format!("data: {event}\n\n");
                if stream.write_all(frame.as_bytes()).is_err() || stream.flush().is_err() {
                    return;
                }
                if slow {
                    thread::sleep(Duration::from_millis(25));
                }
            }
            let _ = stream.write_all(b"data: [DONE]\n\n");
            let _ = stream.flush();
        }
        "/completion" => {
            let req: Value = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
            control
                .recorded_completion_requests
                .lock()
                .unwrap()
                .push(req);

            let header =
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
            if stream.write_all(header.as_bytes()).is_err() {
                return;
            }
            let events = [
                json!({ "content": "{\"ok\":", "stop": false }),
                json!({ "content": "true}", "stop": true, "tokens_evaluated": 5, "tokens_predicted": 2, "stopped_eos": true }),
            ];
            for event in events {
                let frame = format!("data: {event}\n\n");
                if stream.write_all(frame.as_bytes()).is_err() {
                    return;
                }
            }
            let _ = stream.flush();
        }
        "/v1/embeddings" => {
            let req: Value = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
            let inputs = req["input"].as_array().cloned().unwrap_or_default();
            // Return out-of-order indices to verify index sorting!
            let mut data = Vec::new();
            for (idx, _item) in inputs.iter().enumerate().rev() {
                data.push(json!({
                    "index": idx,
                    "embedding": [3.0_f32, 4.0_f32, 0.0_f32, 0.0_f32]
                }));
            }
            send_http_json(&mut stream, "200 OK", &json!({ "data": data }));
        }
        _ => {
            send_http_json(
                &mut stream,
                "404 Not Found",
                &json!({ "error": "unknown endpoint" }),
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Minimal ONNX embedding graph builder:
//   input_ids: i64[batch, seq], attention_mask: i64[batch, seq]
//   -> Cast(input_ids, FLOAT) -> Unsqueeze(axis=2) -> Concat([x, x], axis=2)
//   -> last_hidden_state: f32[batch, seq, 2]
// ---------------------------------------------------------------------------

fn pb_varint(buf: &mut Vec<u8>, mut value: u64) {
    loop {
        let mut byte = (value & 0x7f) as u8;
        value >>= 7;
        if value != 0 {
            byte |= 0x80;
        }
        buf.push(byte);
        if value == 0 {
            break;
        }
    }
}

fn pb_tag(buf: &mut Vec<u8>, field: u32, wire_type: u32) {
    pb_varint(buf, u64::from((field << 3) | wire_type));
}

fn pb_int64(buf: &mut Vec<u8>, field: u32, value: i64) {
    pb_tag(buf, field, 0);
    pb_varint(buf, value.cast_unsigned());
}

fn pb_bytes(buf: &mut Vec<u8>, field: u32, payload: &[u8]) {
    pb_tag(buf, field, 2);
    pb_varint(buf, payload.len() as u64);
    buf.extend_from_slice(payload);
}

fn pb_str(buf: &mut Vec<u8>, field: u32, value: &str) {
    pb_bytes(buf, field, value.as_bytes());
}

fn pb_attr_int(name: &str, value: i64) -> Vec<u8> {
    let mut attr = Vec::new();
    pb_str(&mut attr, 1, name);
    pb_int64(&mut attr, 3, value); // i = field 3
    pb_int64(&mut attr, 20, 2); // type = AttributeProto.INT (2)
    attr
}

fn pb_value_info_dynamic(name: &str, elem_type: i64, dims: &[Option<i64>]) -> Vec<u8> {
    let mut shape_msg = Vec::new();
    for (idx, dim) in dims.iter().enumerate() {
        let mut dim_msg = Vec::new();
        match dim {
            Some(v) => pb_int64(&mut dim_msg, 1, *v),
            None => pb_str(&mut dim_msg, 2, &format!("d{idx}")),
        }
        pb_bytes(&mut shape_msg, 1, &dim_msg);
    }

    let mut tensor_type = Vec::new();
    pb_int64(&mut tensor_type, 1, elem_type);
    pb_bytes(&mut tensor_type, 2, &shape_msg);

    let mut type_proto = Vec::new();
    pb_bytes(&mut type_proto, 1, &tensor_type);

    let mut vi = Vec::new();
    pb_str(&mut vi, 1, name);
    pb_bytes(&mut vi, 2, &type_proto);
    vi
}

fn pb_tensor_i64_1d(name: &str, values: &[i64]) -> Vec<u8> {
    let mut tensor = Vec::new();
    pb_int64(&mut tensor, 1, i64::try_from(values.len()).unwrap()); // dims
    pb_int64(&mut tensor, 2, 7); // data_type = INT64 (7)
    let raw: Vec<u8> = values.iter().copied().flat_map(i64::to_le_bytes).collect();
    pb_str(&mut tensor, 8, name);
    pb_bytes(&mut tensor, 9, &raw);
    tensor
}

fn build_minimal_embedding_onnx() -> Vec<u8> {
    // Node 1: Cast(input_ids) -> ids_f32 (FLOAT = 1)
    let mut cast_node = Vec::new();
    pb_str(&mut cast_node, 1, "input_ids");
    pb_str(&mut cast_node, 2, "ids_f32");
    pb_str(&mut cast_node, 4, "Cast");
    pb_bytes(&mut cast_node, 5, &pb_attr_int("to", 1));

    // Node 2: Unsqueeze(ids_f32, axes=[2]) -> expanded [batch, seq, 1]
    let mut unsq_node = Vec::new();
    pb_str(&mut unsq_node, 1, "ids_f32");
    pb_str(&mut unsq_node, 1, "axes_const");
    pb_str(&mut unsq_node, 2, "expanded");
    pb_str(&mut unsq_node, 4, "Unsqueeze");

    // Node 3: Concat([expanded, expanded], axis=2) -> last_hidden_state [batch, seq, 2]
    let mut concat_node = Vec::new();
    pb_str(&mut concat_node, 1, "expanded");
    pb_str(&mut concat_node, 1, "expanded");
    pb_str(&mut concat_node, 2, "last_hidden_state");
    pb_str(&mut concat_node, 4, "Concat");
    pb_bytes(&mut concat_node, 5, &pb_attr_int("axis", 2));

    let mut graph = Vec::new();
    pb_bytes(&mut graph, 1, &cast_node);
    pb_bytes(&mut graph, 1, &unsq_node);
    pb_bytes(&mut graph, 1, &concat_node);
    pb_str(&mut graph, 2, "tiny_embed_graph");
    pb_bytes(&mut graph, 5, &pb_tensor_i64_1d("axes_const", &[2]));
    pb_bytes(
        &mut graph,
        11,
        &pb_value_info_dynamic("input_ids", 7, &[None, None]),
    );
    pb_bytes(
        &mut graph,
        11,
        &pb_value_info_dynamic("attention_mask", 7, &[None, None]),
    );
    pb_bytes(
        &mut graph,
        12,
        &pb_value_info_dynamic("last_hidden_state", 1, &[None, None, Some(2)]),
    );

    let mut opset = Vec::new();
    pb_int64(&mut opset, 2, 13);

    let mut model = Vec::new();
    pb_int64(&mut model, 1, 7);
    pb_bytes(&mut model, 7, &graph);
    pb_bytes(&mut model, 8, &opset);
    model
}

fn minimal_embed_tokenizer_json() -> &'static str {
    r#"{
      "version": "1.0",
      "truncation": null,
      "padding": null,
      "added_tokens": [
        { "id": 0, "content": "[UNK]", "single_word": false, "lstrip": false, "rstrip": false, "normalized": false, "special": true }
      ],
      "normalizer": null,
      "pre_tokenizer": { "type": "WhitespaceSplit" },
      "post_processor": null,
      "decoder": null,
      "model": {
        "type": "WordLevel",
        "vocab": {
          "[UNK]": 0,
          "alpha": 2,
          "beta": 4,
          "gamma": 6
        },
        "unk_token": "[UNK]"
      }
    }"#
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[test]
fn llama_server_cli_args_cover_text_and_embedding_flags() {
    let spec = LlamaServerSpawnSpec {
        model_path: std::path::PathBuf::from("/models/qwen.gguf"),
        host: "127.0.0.1".into(),
        port: 41234,
        api_key: "secret-token".into(),
        context_length: Some(8192),
        gpu_layers: Some(99),
        device: Some("Vulkan1".into()),
        threads: Some(4),
        embedding: true,
    };
    let args: Vec<String> = build_llama_server_args(&spec)
        .into_iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        args,
        vec![
            "--model",
            "/models/qwen.gguf",
            "--host",
            "127.0.0.1",
            "--port",
            "41234",
            "--ctx-size",
            "8192",
            "--n-gpu-layers",
            "99",
            "--device",
            "Vulkan1",
            "--threads",
            "4",
            "--embedding",
        ]
    );
}

#[test]
#[allow(clippy::too_many_lines)]
fn llama_text_session_supports_json_schema_streaming_cancel_and_crash_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let gguf_path = dir.path().join("qwen-test.gguf");
    fs::write(&gguf_path, build_synthetic_gguf("qwen2", 8192, 896)).unwrap();

    let control = Arc::new(MockServerControl::new(2)); // 2x 503 warmup before 200 OK
    let backend = Arc::new(LlamaCppBackend::with_spawner(
        Arc::new(MockLlamaSpawner {
            control: Arc::clone(&control),
        }),
        Duration::from_secs(5),
    ));
    let manager = ModelSessionManager::new(vec![backend], SessionBudget::default());

    let files = ResolvedModelFiles {
        entry_path: gguf_path,
        root_dir: dir.path().to_path_buf(),
        tokenizer_path: None,
    };

    let owner = manager.create_owner().unwrap();
    // 1. Open session (waits through 503 warmup until healthy)
    let opened = manager
        .open_text_session_blocking(
            &manager.begin_open(&owner, "m-qwen").unwrap(),
            ModelFormat::Gguf,
            &files,
            &TextSessionOptions::default(),
        )
        .expect("open llama text session");
    assert_eq!(opened.context_length, 8192);
    assert_eq!(control.spawn_count.load(Ordering::Acquire), 1);

    let (session, _cancel, guard) = manager
        .acquire_text_session(&opened.session_id, &owner, None)
        .unwrap();

    // 2. countTokens
    let count = session
        .count_tokens("hello amll ttml tool")
        .expect("count_tokens succeeds");
    assert_eq!(count, 4);

    // 3. Structured JSON Schema output in chat mode
    let schema = json!({
        "type": "object",
        "properties": { "lines": { "type": "array", "items": { "type": "string" } } },
        "required": ["lines"]
    });
    let mut chunks = Vec::new();
    let result = session
        .generate(
            &TextGenerateRequest {
                mode: TextGenerateMode::Chat {
                    messages: vec![TextChatMessage {
                        role: TextChatRole::User,
                        content: "clean lyrics".into(),
                    }],
                },
                max_tokens: Some(128),
                temperature: Some(0.1),
                top_p: Some(0.9),
                top_k: Some(40),
                repeat_penalty: Some(1.1),
                seed: Some(42),
                stop: Some(vec!["END".into()]),
                response_format: Some(TextResponseFormat::JsonSchema {
                    schema: schema.clone(),
                    name: Some("cleaned_lyrics".into()),
                }),
            },
            &mut |chunk: TextGenerateChunk| {
                chunks.push(chunk);
                true
            },
        )
        .expect("chat json_schema generation succeeds");

    assert_eq!(result.finish_reason, TextGenerateFinishReason::Stop);
    assert_eq!(result.usage.prompt_tokens, 12);
    assert_eq!(result.usage.completion_tokens, 3);
    assert_eq!(chunks.len(), 3);
    let parsed_json: Value = serde_json::from_str(&result.text).expect("valid structured JSON");
    assert_eq!(parsed_json, json!({ "lines": ["hello", "world"] }));

    // Verify wire request carried json_schema with strict: true
    let recorded_chat = control.recorded_chat_requests.lock().unwrap();
    assert_eq!(recorded_chat[0]["response_format"]["type"], "json_schema");
    assert_eq!(
        recorded_chat[0]["response_format"]["json_schema"]["name"],
        "cleaned_lyrics"
    );
    assert_eq!(
        recorded_chat[0]["response_format"]["json_schema"]["strict"],
        true
    );
    assert_eq!(
        recorded_chat[0]["response_format"]["json_schema"]["schema"],
        schema
    );
    drop(recorded_chat);

    // 4. Complete mode with json_schema
    let mut complete_chunks = Vec::new();
    let complete_res = session
        .generate(
            &TextGenerateRequest {
                mode: TextGenerateMode::Complete {
                    prompt: "return ok json".into(),
                },
                max_tokens: Some(32),
                temperature: None,
                top_p: None,
                top_k: None,
                repeat_penalty: None,
                seed: None,
                stop: None,
                response_format: Some(TextResponseFormat::JsonSchema {
                    schema: json!({ "type": "object" }),
                    name: None,
                }),
            },
            &mut |chunk| {
                complete_chunks.push(chunk);
                true
            },
        )
        .expect("complete mode succeeds");
    assert_eq!(complete_chunks.len(), 2);
    assert_eq!(complete_res.text, r#"{"ok":true}"#);
    assert_eq!(complete_res.usage.prompt_tokens, 5);
    assert_eq!(complete_res.usage.completion_tokens, 2);

    // 5. Context overflow mapping
    let overflow_err = session
        .generate(
            &TextGenerateRequest {
                mode: TextGenerateMode::Chat {
                    messages: vec![TextChatMessage {
                        role: TextChatRole::User,
                        content: "OVERFLOW_CONTEXT".into(),
                    }],
                },
                max_tokens: None,
                temperature: None,
                top_p: None,
                top_k: None,
                repeat_penalty: None,
                seed: None,
                stop: None,
                response_format: None,
            },
            &mut |_| true,
        )
        .unwrap_err();
    assert_eq!(overflow_err.code, ModelErrorCode::ContextOverflow);

    for mode in [
        json!({"kind":"chat", "messages":[]}),
        json!({"kind":"complete","prompt":"x"}),
    ] {
        let request: TextGenerateRequest = serde_json::from_value(json!({"mode":mode})).unwrap();
        for frames in [
            "data: {\"error\":{\"message\":\"failed\"}}\n\ndata: [DONE]\n\n",
            "data: {\"content\":\"partial\",\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n",
        ] {
            *control.next_stream.lock().unwrap() = Some(frames);
            let error = session.generate(&request, &mut |_| true).unwrap_err();
            assert_eq!(error.code, ModelErrorCode::InferenceFailed);
        }
        let cancel = RequestCancellation::default();
        *control.cancel_before_headers.lock().unwrap() = Some(cancel.clone());
        let error = session
            .generate_cancellable(&request, &mut |_| true, &cancel)
            .unwrap_err();
        assert_eq!(error.code, ModelErrorCode::Cancelled);
        assert!(session.is_healthy());
    }

    // 6. Streaming cancellation (on_chunk returns false after first chunk)
    control.simulate_slow_stream.store(true, Ordering::Release);
    let mut seen_before_cancel = 0_u32;
    let cancel_err = session
        .generate(
            &TextGenerateRequest {
                mode: TextGenerateMode::Chat {
                    messages: vec![TextChatMessage {
                        role: TextChatRole::User,
                        content: "stream slowly".into(),
                    }],
                },
                max_tokens: None,
                temperature: None,
                top_p: None,
                top_k: None,
                repeat_penalty: None,
                seed: None,
                stop: None,
                response_format: None,
            },
            &mut |_| {
                seen_before_cancel += 1;
                false // cancel immediately after 1st chunk
            },
        )
        .unwrap_err();
    assert_eq!(cancel_err.code, ModelErrorCode::Cancelled);
    assert_eq!(seen_before_cancel, 1);
    control.simulate_slow_stream.store(false, Ordering::Release);

    // 7. Sidecar crash detection, unhealthy eviction & clean recovery
    control.simulate_crash();
    let crash_err = session.count_tokens("after crash").unwrap_err();
    assert_eq!(crash_err.code, ModelErrorCode::InferenceFailed);
    assert!(!session.is_healthy());
    drop(guard);
    drop(session);

    // Even with max_text_sessions = 1, opening a new session evicts the dead one and recovers!
    let recovered = manager
        .open_text_session_blocking(
            &manager.begin_open(&owner, "m-qwen").unwrap(),
            ModelFormat::Gguf,
            &files,
            &TextSessionOptions::default(),
        )
        .expect("recover by spawning fresh sidecar");
    assert_ne!(recovered.session_id, opened.session_id);
    assert_eq!(control.spawn_count.load(Ordering::Acquire), 2);

    // 8. Closing session kills the sidecar process immediately (releasing VRAM)
    assert!(manager.close_session(&owner, &recovered.session_id).unwrap());
    assert!(control.killed.load(Ordering::Acquire));
}

#[test]
fn llama_embedding_session_with_l2_normalization() {
    let app_dir = tempfile::tempdir().unwrap();
    let src_dir = tempfile::tempdir().unwrap();

    let gguf_path = src_dir.path().join("bge-m3.gguf");
    fs::write(&gguf_path, build_synthetic_gguf("bert", 512, 4)).unwrap();

    let control = Arc::new(MockServerControl::new(0));
    let llama_backend = Arc::new(LlamaCppBackend::with_spawner(
        Arc::new(MockLlamaSpawner {
            control: Arc::clone(&control),
        }),
        Duration::from_secs(5),
    ));

    let mut registry = ModelRegistry::load_or_init(app_dir.path().to_path_buf()).unwrap();
    let gguf_record = registry
        .import_path(&gguf_path, ModelImportMode::Reference, None, None)
        .unwrap();
    let manager = ModelSessionManager::new(vec![llama_backend], SessionBudget::default());

    let owner = manager.create_owner().unwrap();
    // Test GGUF embedding via LlamaCppBackend (raw + L2 normalized + binary packet roundtrip)
    let gguf_files = registry.resolve_files(&gguf_record.model_id).unwrap();
    let gguf_opened = manager
        .open_embedding_session_blocking(
            &manager.begin_open(&owner, &gguf_record.model_id).unwrap(),
            gguf_record.format,
            &gguf_files,
            &EmbeddingSessionOptions::default(),
        )
        .expect("open gguf embedding session");
    assert_eq!(gguf_opened.dimensions, 4);

    let (gguf_session, _, _g1) = manager
        .acquire_embedding_session(&gguf_opened.session_id, &owner, None)
        .unwrap();
    let cancel = RequestCancellation::default();
    *control.cancel_before_headers.lock().unwrap() = Some(cancel.clone());
    let error = gguf_session
        .embed_cancellable(
            &EmbedRequest {
                texts: vec!["cancel".into()],
                normalize: false,
            },
            &cancel,
        )
        .unwrap_err();
    assert_eq!(error.code, ModelErrorCode::Cancelled);
    assert!(gguf_session.is_healthy());
    let norm_tensor = gguf_session
        .embed(&EmbedRequest {
            texts: vec!["line one".into(), "line two".into()],
            normalize: true,
        })
        .expect("gguf embed succeeds");
    assert_eq!(norm_tensor.dtype, TensorDType::F32);
    assert_eq!(norm_tensor.dims, vec![2, 4]);

    let packet = encode_tensor_packet(&[norm_tensor]).unwrap();
    let decoded = decode_tensor_packet(&packet).unwrap();
    let floats: Vec<f32> = decoded[0]
        .data
        .as_chunks::<4>()
        .0
        .iter()
        .copied()
        .map(f32::from_le_bytes)
        .collect();
    // [3, 4, 0, 0] normalized -> [0.6, 0.8, 0.0, 0.0]
    assert!((floats[0] - 0.6).abs() < 1e-5);
    assert!((floats[1] - 0.8).abs() < 1e-5);
    assert!((floats[2]).abs() < 1e-5);
}

#[test]
#[ignore = "requires AMLL_TEST_ORT_DYLIB pointing to ONNX Runtime 1.31+"]
#[allow(clippy::too_many_lines)]
fn ort_embedding_session_with_l2_normalization() {
    let app_dir = tempfile::tempdir().unwrap();
    let src_dir = tempfile::tempdir().unwrap();
    let onnx_dir = src_dir.path().join("tiny-embed-onnx");
    fs::create_dir_all(onnx_dir.join("assets")).unwrap();
    fs::write(onnx_dir.join("model.onnx"), build_minimal_embedding_onnx()).unwrap();
    fs::write(
        onnx_dir.join("assets/tokenizer.json"),
        minimal_embed_tokenizer_json(),
    )
    .unwrap();
    let mut registry = ModelRegistry::load_or_init(app_dir.path().to_path_buf()).unwrap();
    let onnx_record = registry
        .import_path(&onnx_dir, ModelImportMode::Reference, None, None)
        .unwrap();
    let path = std::env::var_os("AMLL_TEST_ORT_DYLIB").unwrap();
    let manager = ModelSessionManager::new(
        vec![Arc::new(OrtBackend::from_path(path.into()))],
        SessionBudget::default(),
    );
    let owner = manager.create_owner().unwrap();
    let onnx_files = registry.resolve_files(&onnx_record.model_id).unwrap();
    let onnx_opened = manager
        .open_embedding_session_blocking(
            &manager.begin_open(&owner, &onnx_record.model_id).unwrap(),
            onnx_record.format,
            &onnx_files,
            &EmbeddingSessionOptions {
                // ORT has no Vulkan adapter. The CPU fallback must still run.
                provider: Some(ExecutionProvider::Vulkan),
                threads: Some(1),
            },
        )
        .expect("open onnx embedding session");
    assert_eq!(onnx_opened.dimensions, 2);

    let (onnx_session, _, _g2) = manager
        .acquire_embedding_session(&onnx_opened.session_id, &owner, None)
        .unwrap();

    // "alpha" -> [2], "alpha beta" -> [2, 4] (mean = 3.0)
    // Output per token is [id, id], so mean-pooled unnormalized vectors are [2, 2] and [3, 3]
    let raw_onnx = onnx_session
        .embed(&EmbedRequest {
            texts: vec!["alpha".into(), "alpha beta".into()],
            normalize: false,
        })
        .expect("onnx raw embed succeeds");
    assert_eq!(raw_onnx.dims, vec![2, 2]);
    let raw_vals: Vec<f32> = raw_onnx
        .data
        .as_chunks::<4>()
        .0
        .iter()
        .copied()
        .map(f32::from_le_bytes)
        .collect();
    assert!((raw_vals[0] - 2.0).abs() < 1e-5);
    assert!((raw_vals[1] - 2.0).abs() < 1e-5);
    assert!((raw_vals[2] - 3.0).abs() < 1e-5);
    assert!((raw_vals[3] - 3.0).abs() < 1e-5);

    // A long middle row forces two batch boundaries under the padded token budget.
    let split = onnx_session
        .embed(&EmbedRequest {
            texts: vec!["alpha".into(), "beta ".repeat(4097), "gamma".into()],
            normalize: false,
        })
        .unwrap();
    assert_eq!(split.dims, vec![3, 2]);
    let expected: Vec<_> = [2.0_f32, 2.0, 4.0, 4.0, 6.0, 6.0]
        .into_iter()
        .flat_map(f32::to_le_bytes)
        .collect();
    assert_eq!(split.data, expected);
    let oversized = onnx_session
        .embed(&EmbedRequest {
            texts: vec!["beta ".repeat(8193)],
            normalize: false,
        })
        .unwrap_err();
    assert_eq!(oversized.code, ModelErrorCode::ResourceLimit);

    // With L2 normalization, [2, 2] and [3, 3] both become [1/sqrt(2), 1/sqrt(2)]
    let norm_onnx = onnx_session
        .embed(&EmbedRequest {
            texts: vec!["alpha".into(), "alpha beta".into()],
            normalize: true,
        })
        .expect("onnx normalized embed succeeds");
    let norm_vals: Vec<f32> = norm_onnx
        .data
        .as_chunks::<4>()
        .0
        .iter()
        .copied()
        .map(f32::from_le_bytes)
        .collect();
    let inv_sqrt2 = std::f32::consts::FRAC_1_SQRT_2;
    for val in norm_vals {
        assert!((val - inv_sqrt2).abs() < 1e-5);
    }
}
