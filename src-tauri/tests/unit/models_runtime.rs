use std::{fs, sync::Arc, thread, time::Duration};

use super::{
    engine::{
        ModelBackend, ResolvedModelFiles, TensorSession, TensorSessionOptions, TokenizerHandle,
    },
    error::{ModelError, ModelErrorCode},
    inference::TokenizeOptions,
    metadata::{
        ExecutionProvider, ModelCapability, ModelFormat, ModelImportMode, TensorDType, TensorSpec,
    },
    ort_backend::OrtBackend,
    packet::{TensorData, decode_tensor_packet, encode_tensor_packet},
    registry::ModelRegistry,
    session_manager::{ModelSessionManager, SessionBudget},
};

// ---------------------------------------------------------------------------
// Minimal pure-Rust ONNX protobuf builder for `y = Add(a, b)` (f32[N])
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

fn build_value_info_f32(name: &str, dim: i64) -> Vec<u8> {
    let mut dim_msg = Vec::new();
    pb_int64(&mut dim_msg, 1, dim);

    let mut shape_msg = Vec::new();
    pb_bytes(&mut shape_msg, 1, &dim_msg);

    let mut tensor_type_msg = Vec::new();
    pb_int64(&mut tensor_type_msg, 1, 1); // TensorProto.DataType.FLOAT = 1
    pb_bytes(&mut tensor_type_msg, 2, &shape_msg);

    let mut type_proto_msg = Vec::new();
    pb_bytes(&mut type_proto_msg, 1, &tensor_type_msg);

    let mut value_info = Vec::new();
    pb_str(&mut value_info, 1, name);
    pb_bytes(&mut value_info, 2, &type_proto_msg);
    value_info
}

fn build_minimal_add_onnx(len: i64) -> Vec<u8> {
    let mut node = Vec::new();
    pb_str(&mut node, 1, "a");
    pb_str(&mut node, 1, "b");
    pb_str(&mut node, 2, "y");
    pb_str(&mut node, 4, "Add");

    let mut graph = Vec::new();
    pb_bytes(&mut graph, 1, &node);
    pb_str(&mut graph, 2, "add_graph");
    pb_bytes(&mut graph, 11, &build_value_info_f32("a", len));
    pb_bytes(&mut graph, 11, &build_value_info_f32("b", len));
    pb_bytes(&mut graph, 12, &build_value_info_f32("y", len));

    let mut opset = Vec::new();
    pb_int64(&mut opset, 2, 13);

    let mut model = Vec::new();
    pb_int64(&mut model, 1, 7); // ir_version = 7
    pb_bytes(&mut model, 7, &graph);
    pb_bytes(&mut model, 8, &opset);
    model
}

fn minimal_wordlevel_tokenizer_json() -> &'static str {
    r###"{
      "version": "1.0",
      "truncation": null,
      "padding": null,
      "added_tokens": [
        { "id": 0, "content": "[UNK]", "single_word": false, "lstrip": false, "rstrip": false, "normalized": false, "special": true }
      ],
      "normalizer": null,
      "pre_tokenizer": { "type": "WhitespaceSplit" },
      "post_processor": null,
      "decoder": { "type": "WordPiece", "prefix": "##", "cleanup": true },
      "model": {
        "type": "WordLevel",
        "vocab": {
          "[UNK]": 0,
          "hello": 1,
          "amll": 2,
          "lyrics": 3
        },
        "unk_token": "[UNK]"
      }
    }"###
}

// ---------------------------------------------------------------------------
// Integration tests with real `ort` + `tokenizers`
// ---------------------------------------------------------------------------

fn run_add_packet_roundtrip(session: &dyn TensorSession, a: &[f32], b: &[f32]) -> Vec<f32> {
    let a_bytes: Vec<u8> = a.iter().copied().flat_map(f32::to_le_bytes).collect();
    let b_bytes: Vec<u8> = b.iter().copied().flat_map(f32::to_le_bytes).collect();
    let input_packet = encode_tensor_packet(&[
        TensorData {
            name: "a".into(),
            dtype: TensorDType::F32,
            dims: vec![a.len()],
            data: a_bytes,
        },
        TensorData {
            name: "b".into(),
            dtype: TensorDType::F32,
            dims: vec![b.len()],
            data: b_bytes,
        },
    ])
    .unwrap();

    let decoded_inputs = decode_tensor_packet(&input_packet).unwrap();
    let outputs = session.run(decoded_inputs).expect("ort run succeeds");
    let output_packet = encode_tensor_packet(&outputs).unwrap();
    let decoded_outputs = decode_tensor_packet(&output_packet).unwrap();

    assert_eq!(decoded_outputs.len(), 1);
    assert_eq!(decoded_outputs[0].name, "y");
    assert_eq!(decoded_outputs[0].dtype, TensorDType::F32);
    assert_eq!(decoded_outputs[0].dims, vec![a.len()]);
    decoded_outputs[0]
        .data
        .as_chunks::<4>()
        .0
        .iter()
        .copied()
        .map(f32::from_le_bytes)
        .collect()
}

#[test]
fn missing_ort_does_not_load_an_ambient_runtime_or_leak_paths() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("private-runtime");
    let backend = OrtBackend::from_path(path.clone());
    let error = backend.probe().unwrap_err();
    assert!(!error.message.contains("private-runtime"));
    assert!(!OrtBackend::is_loaded(&path));
    assert!(!backend.is_available());
}

#[test]
#[ignore = "requires AMLL_TEST_ORT_DYLIB pointing to ONNX Runtime 1.31+"]
fn ort_backend_runs_minimal_onnx_graph_with_packet_roundtrip_and_tokenizer() {
    let app_dir = tempfile::tempdir().unwrap();
    let src_dir = tempfile::tempdir().unwrap();
    let model_dir = src_dir.path().join("tiny-add");
    fs::create_dir_all(&model_dir).unwrap();
    fs::write(model_dir.join("model.onnx"), build_minimal_add_onnx(3)).unwrap();
    fs::write(
        model_dir.join("tokenizer.json"),
        minimal_wordlevel_tokenizer_json(),
    )
    .unwrap();

    let mut registry = ModelRegistry::load_or_init(app_dir.path().to_path_buf()).unwrap();
    let record = registry
        .import_path(&model_dir, ModelImportMode::Reference, None, None)
        .expect("import minimal onnx dir");
    assert_eq!(record.format, ModelFormat::Onnx);
    assert!(record.capabilities.contains(&ModelCapability::Tensor));
    assert!(record.capabilities.contains(&ModelCapability::Tokenizer));

    let path = std::path::PathBuf::from(std::env::var_os("AMLL_TEST_ORT_DYLIB").unwrap());
    let manager = ModelSessionManager::new(
        vec![Arc::new(OrtBackend::from_path(path.clone()))],
        SessionBudget::default(),
    );
    let owner = manager.create_owner().unwrap();
    let info = manager.runtime_info();
    assert!(info.available);
    assert!(info.supported_formats.contains(&ModelFormat::Onnx));
    assert!(
        info.supported_capabilities
            .contains(&ModelCapability::Tensor)
    );
    assert!(
        info.supported_capabilities
            .contains(&ModelCapability::Tokenizer)
    );
    assert!(info.providers.contains(&ExecutionProvider::Cpu));
    assert!(OrtBackend::is_loaded(&path));
    let other = OrtBackend::from_path(app_dir.path().join("new-version"));
    assert!(
        other
            .probe()
            .unwrap_err()
            .message
            .contains("restart required")
    );
    assert!(OrtBackend::from_path(path).probe().is_ok());

    let files = registry.resolve_files(&record.model_id).unwrap();
    let opened = manager
        .open_tensor_session_blocking(
            &manager.begin_open(&owner, &record.model_id).unwrap(),
            record.format,
            &files,
            &TensorSessionOptions {
                provider: Some(ExecutionProvider::Auto),
                intra_threads: Some(1),
                inter_threads: Some(1),
            },
        )
        .expect("open ort session");

    assert_eq!(opened.model_id, record.model_id);
    assert!(opened.has_tokenizer);
    assert_eq!(opened.inputs.len(), 2);
    assert_eq!(opened.inputs[0].name, "a");
    assert_eq!(opened.inputs[0].dtype, TensorDType::F32);
    assert_eq!(opened.inputs[0].dims, vec![Some(3)]);
    assert_eq!(opened.outputs.len(), 1);
    assert_eq!(opened.outputs[0].name, "y");

    let (session, _cancel, _guard) = manager
        .acquire_tensor_session(&opened.session_id, &owner, None)
        .unwrap();
    let y_vals =
        run_add_packet_roundtrip(session.as_ref(), &[1.5, -2.0, 3.25], &[0.5, 6.25, -1.25]);
    assert_eq!(y_vals, vec![2.0_f32, 4.25_f32, 2.0_f32]);

    let tokenizer: &dyn TokenizerHandle = session.tokenizer().expect("tokenizer attached");
    let encoded = tokenizer
        .encode(
            "hello amll lyrics",
            TokenizeOptions {
                add_special_tokens: false,
            },
        )
        .expect("tokenize succeeds");
    assert_eq!(encoded.ids, vec![1, 2, 3]);
    assert_eq!(encoded.attention_mask, vec![1, 1, 1]);
    let decoded = tokenizer
        .decode(&encoded.ids, true)
        .expect("detokenize succeeds");
    assert_eq!(decoded, "hello amll lyrics");
}

// ---------------------------------------------------------------------------
// Session manager budget, LRU, owner isolation & cancellation unit tests
// ---------------------------------------------------------------------------

struct StubTensorSession {
    specs: Vec<TensorSpec>,
}

impl TensorSession for StubTensorSession {
    fn inputs(&self) -> &[TensorSpec] {
        &self.specs
    }

    fn outputs(&self) -> &[TensorSpec] {
        &self.specs
    }

    fn run(&self, inputs: Vec<TensorData>) -> Result<Vec<TensorData>, ModelError> {
        Ok(inputs)
    }
}

#[derive(Default)]
struct StubBackend {
    on_load: Option<Box<dyn Fn() -> Result<(), ModelError> + Send + Sync>>,
}

impl ModelBackend for StubBackend {
    fn name(&self) -> &'static str {
        "stub"
    }

    fn supported_formats(&self) -> &'static [ModelFormat] {
        &[ModelFormat::Onnx]
    }

    fn supported_capabilities(&self) -> &'static [ModelCapability] {
        &[ModelCapability::Tensor]
    }

    fn supported_providers(&self) -> Vec<ExecutionProvider> {
        vec![ExecutionProvider::Cpu]
    }

    fn open_tensor_session(
        &self,
        _files: &ResolvedModelFiles,
        _options: &TensorSessionOptions,
    ) -> Result<Box<dyn TensorSession>, ModelError> {
        if let Some(on_load) = &self.on_load {
            on_load()?;
        }
        Ok(Box::new(StubTensorSession { specs: Vec::new() }))
    }
}

fn dummy_files() -> ResolvedModelFiles {
    ResolvedModelFiles {
        entry_path: std::path::PathBuf::from("dummy.onnx"),
        root_dir: std::path::PathBuf::from("."),
        tokenizer_path: None,
    }
}

#[test]
fn session_manager_enforces_lru_budget_owner_isolation_and_cancellation() {
    let manager = ModelSessionManager::new(
        vec![Arc::new(StubBackend::default())],
        SessionBudget {
            max_tensor_sessions: 2,
            max_text_sessions: 1,
            max_embedding_sessions: 2,
            idle_unload_ms: 60_000,
        },
    );
    let files = dummy_files();
    let opts = TensorSessionOptions::default();

    let a = manager.create_owner().unwrap();
    let b = manager.create_owner().unwrap();
    let c = manager.create_owner().unwrap();
    let open = |owner, model_id| {
        manager.open_tensor_session_blocking(
            &manager.begin_open(owner, model_id).unwrap(),
            ModelFormat::Onnx,
            &files,
            &opts,
        )
    };
    let s1 = open(&a, "m1").unwrap();
    thread::sleep(Duration::from_millis(5));
    let s2 = open(&b, "m2").unwrap();

    // Opening s3 evicts s1 (oldest idle session)
    let s3 = open(&a, "m3").unwrap();
    assert_eq!(
        manager
            .acquire_tensor_session(&s1.session_id, &a, None)
            .err()
            .unwrap()
            .code,
        ModelErrorCode::SessionNotFound
    );

    // Wrong owner is rejected with PermissionDenied
    assert_eq!(
        manager
            .acquire_tensor_session(&s2.session_id, &a, None)
            .err()
            .unwrap()
            .code,
        ModelErrorCode::PermissionDenied
    );

    // Hold both s2 and s3 in-flight -> opening s4 fails with ResourceLimit
    let (_h2, tok2, g2) = manager
        .acquire_tensor_session(&s2.session_id, &b, Some("req-2".into()))
        .unwrap();
    let (_h3, tok3, g3) = manager
        .acquire_tensor_session(&s3.session_id, &a, Some("req-3".into()))
        .unwrap();
    assert_eq!(
        open(&c, "m4").unwrap_err().code,
        ModelErrorCode::ResourceLimit
    );

    assert_eq!(
        manager.list_sessions(&a).unwrap()[0].session_id,
        s3.session_id
    );
    assert_eq!(
        manager.close_session(&a, &s2.session_id).unwrap_err().code,
        ModelErrorCode::PermissionDenied
    );
    assert!(!manager.cancel_request(&a, "req-2").unwrap());
    let (_, same_id, _same_guard) = manager
        .acquire_tensor_session(&s3.session_id, &a, Some("req-2".into()))
        .unwrap();
    assert!(manager.cancel_request(&a, "req-2").unwrap());
    assert!(same_id.is_cancelled());
    assert!(!tok2.is_cancelled());
    assert!(manager.begin_open("plugin:a", "m1").is_err());

    // Explicit request cancellation flips only the targeted token
    assert!(manager.cancel_request(&b, "req-2").unwrap());
    assert!(tok2.is_cancelled());
    assert!(!tok3.is_cancelled());

    // Releasing plugin:a releases s3 and cancels req-3, leaving plugin:b intact
    let released = manager.release_owner_sessions(&a).unwrap();
    assert_eq!(released, 1);
    assert!(tok3.is_cancelled());
    drop(g2);
    drop(g3);
    assert_eq!(manager.list_sessions(&b).unwrap().len(), 1);

    // Page-load reset clears remaining sessions
    manager.reset_all_sessions();
    assert_eq!(
        manager.list_sessions(&b).unwrap_err().code,
        ModelErrorCode::PermissionDenied
    );
}

#[test]
fn capacity_is_reserved_during_load_and_until_cancelled_worker_exits() {
    use std::sync::{
        Barrier,
        atomic::{AtomicBool, Ordering},
    };

    let barrier = Arc::new(Barrier::new(2));
    let loading = Arc::clone(&barrier);
    let first = AtomicBool::new(true);
    let backend = StubBackend {
        on_load: Some(Box::new(move || {
            if first.swap(false, Ordering::SeqCst) {
                loading.wait();
                loading.wait();
                return Err(ModelError::new(ModelErrorCode::InvalidModel, "load failed"));
            }
            Ok(())
        })),
    };
    let manager = ModelSessionManager::new(
        vec![Arc::new(backend)],
        SessionBudget {
            max_tensor_sessions: 1,
            ..SessionBudget::default()
        },
    );
    let owner = manager.create_owner().unwrap();
    let open = || {
        manager.open_tensor_session_blocking(
            &manager.begin_open(&owner, "model").unwrap(),
            ModelFormat::Onnx,
            &dummy_files(),
            &TensorSessionOptions::default(),
        )
    };
    thread::scope(|scope| {
        let pending = scope.spawn(open);
        barrier.wait();
        let concurrent = open();
        barrier.wait();
        assert_eq!(concurrent.unwrap_err().code, ModelErrorCode::ResourceLimit);
        assert_eq!(
            pending.join().unwrap().unwrap_err().code,
            ModelErrorCode::InvalidModel
        );
    });

    let id = open().unwrap().session_id;
    let acquire = || manager.acquire_tensor_session(&id, &owner, Some("req".into()));
    let (session, cancel, guard) = acquire().unwrap();
    assert_eq!(acquire().err().unwrap().code, ModelErrorCode::InvalidInput);
    assert!(manager.cancel_request(&owner, "req").unwrap());
    assert!(cancel.is_cancelled());
    assert_eq!(manager.list_sessions(&owner).unwrap()[0].in_flight, 1);
    assert!(manager.close_session(&owner, &id).unwrap());
    assert_eq!(open().unwrap_err().code, ModelErrorCode::ResourceLimit);
    drop(session);
    drop(guard);
    assert!(open().is_ok());
}

#[path = "models_idle.rs"]
mod idle_tests;

#[test]
fn resident_counts_aggregate_owners_and_unload_only_the_selected_model() {
    let manager = ModelSessionManager::new(
        vec![Arc::new(StubBackend::default())],
        SessionBudget::default(),
    );
    let a = manager.create_owner().unwrap();
    let b = manager.create_owner().unwrap();
    for (owner, model) in [(&a, "shared"), (&b, "shared"), (&a, "other")] {
        manager
            .open_tensor_session_blocking(
                &manager.begin_open(owner, model).unwrap(),
                ModelFormat::Onnx,
                &dummy_files(),
                &TensorSessionOptions::default(),
            )
            .unwrap();
    }
    let counts = || serde_json::to_value(manager.resident_counts().unwrap()).unwrap();
    assert_eq!(counts(), serde_json::json!({"shared": 2, "other": 1}));
    assert_eq!(manager.release_model_sessions("shared").unwrap(), 2);
    assert_eq!(manager.release_model_sessions("shared").unwrap(), 0);
    assert_eq!(counts(), serde_json::json!({"other": 1}));
    assert!(manager.begin_open(&b, "shared").is_ok());
}

#[test]
fn pending_opens_cannot_outlive_owner_model_or_page() {
    let manager = ModelSessionManager::new(
        vec![Arc::new(StubBackend::default())],
        SessionBudget::default(),
    );
    let owner = manager.create_owner().unwrap();
    let other = manager.create_owner().unwrap();
    let open = |ticket| {
        manager.open_tensor_session_blocking(
            ticket,
            ModelFormat::Onnx,
            &dummy_files(),
            &TensorSessionOptions::default(),
        )
    };
    let revoked = manager.begin_open(&owner, "m1").unwrap();
    let stale = manager.begin_open(&other, "m2").unwrap();
    let valid = manager.begin_open(&other, "m1").unwrap();
    manager.release_owner_sessions(&owner).unwrap();
    manager.release_model_sessions("m2").unwrap();
    assert_eq!(open(&revoked).unwrap_err().code, ModelErrorCode::Cancelled);
    assert_eq!(open(&stale).unwrap_err().code, ModelErrorCode::Cancelled);
    assert!(manager.begin_open(&owner, "m1").is_err());
    let opened = open(&valid).unwrap();
    let (_, token, _guard) = manager
        .acquire_tensor_session(&opened.session_id, &other, None)
        .unwrap();
    assert_eq!(manager.release_model_sessions("m1").unwrap(), 1);
    assert!(token.is_cancelled());
    assert_eq!(manager.list_sessions(&other).unwrap().len(), 0);
    let reload = manager.begin_open(&other, "m1").unwrap();
    manager.reset_all_sessions();
    assert_eq!(open(&reload).unwrap_err().code, ModelErrorCode::Cancelled);
}

#[test]
fn invalidation_during_backend_load_prevents_registration() {
    use std::sync::Barrier;

    let barrier = Arc::new(Barrier::new(2));
    let loading = Arc::clone(&barrier);
    let backend = StubBackend {
        on_load: Some(Box::new(move || {
            loading.wait();
            loading.wait();
            Ok(())
        })),
    };
    let manager = ModelSessionManager::new(vec![Arc::new(backend)], SessionBudget::default());
    for revoke_owner in [false, true] {
        let owner = manager.create_owner().unwrap();
        let ticket = manager.begin_open(&owner, "model").unwrap();
        thread::scope(|scope| {
            let pending = scope.spawn(|| {
                manager.open_tensor_session_blocking(
                    &ticket,
                    ModelFormat::Onnx,
                    &dummy_files(),
                    &TensorSessionOptions::default(),
                )
            });
            barrier.wait();
            if revoke_owner {
                manager.release_owner_sessions(&owner).unwrap();
            } else {
                manager.release_model_sessions("model").unwrap();
            }
            barrier.wait();
            assert_eq!(
                pending.join().unwrap().unwrap_err().code,
                ModelErrorCode::Cancelled
            );
        });
    }
}
