use std::fs;

use super::{
    error::ModelErrorCode,
    gguf_probe::probe_gguf_header,
    metadata::{ModelCapability, ModelFormat, ModelImportMode, ModelStatus},
    registry::{ModelListFilter, ModelMetaPatch, ModelRegistry},
};

fn push_gguf_string(buf: &mut Vec<u8>, value: &str) {
    let len = u64::try_from(value.len()).unwrap();
    buf.extend_from_slice(&len.to_le_bytes());
    buf.extend_from_slice(value.as_bytes());
}

fn build_synthetic_gguf_v3(arch: &str, file_type: u32, ctx_len: u32, emb_len: u32, with_chat: bool) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(b"GGUF");
    buf.extend_from_slice(&3_u32.to_le_bytes()); // version 3
    buf.extend_from_slice(&0_u64.to_le_bytes()); // tensor_count

    let kv_count: u64 = if with_chat { 6 } else { 5 };
    buf.extend_from_slice(&kv_count.to_le_bytes());

    // 1. general.architecture (STRING = 8)
    push_gguf_string(&mut buf, "general.architecture");
    buf.extend_from_slice(&8_u32.to_le_bytes());
    push_gguf_string(&mut buf, arch);

    // 2. general.file_type (UINT32 = 4)
    push_gguf_string(&mut buf, "general.file_type");
    buf.extend_from_slice(&4_u32.to_le_bytes());
    buf.extend_from_slice(&file_type.to_le_bytes());

    // 3. <arch>.context_length (UINT32 = 4)
    push_gguf_string(&mut buf, &format!("{arch}.context_length"));
    buf.extend_from_slice(&4_u32.to_le_bytes());
    buf.extend_from_slice(&ctx_len.to_le_bytes());

    // 4. <arch>.embedding_length (UINT32 = 4)
    push_gguf_string(&mut buf, &format!("{arch}.embedding_length"));
    buf.extend_from_slice(&4_u32.to_le_bytes());
    buf.extend_from_slice(&emb_len.to_le_bytes());

    // 5. Unrelated array to verify skip_value (ARRAY = 9 of UINT32 = 4, len 3)
    push_gguf_string(&mut buf, "general.tags");
    buf.extend_from_slice(&9_u32.to_le_bytes());
    buf.extend_from_slice(&4_u32.to_le_bytes());
    buf.extend_from_slice(&3_u64.to_le_bytes());
    buf.extend_from_slice(&1_u32.to_le_bytes());
    buf.extend_from_slice(&2_u32.to_le_bytes());
    buf.extend_from_slice(&3_u32.to_le_bytes());

    if with_chat {
        push_gguf_string(&mut buf, "tokenizer.chat_template");
        buf.extend_from_slice(&8_u32.to_le_bytes());
        push_gguf_string(&mut buf, "{% for m in messages %}{{ m.content }}{% endfor %}");
    }

    buf
}

#[test]
fn gguf_prober_extracts_header_summary_and_rejects_corrupt_files() {
    let dir = tempfile::tempdir().unwrap();
    let gguf_path = dir.path().join("qwen2.5-0.5b-q4_k_m.gguf");
    fs::write(&gguf_path, build_synthetic_gguf_v3("qwen2", 15, 32768, 896, true)).unwrap();

    let summary = probe_gguf_header(&gguf_path).expect("valid GGUF should probe");
    assert_eq!(summary.architecture.as_deref(), Some("qwen2"));
    assert_eq!(summary.quantization.as_deref(), Some("Q4_K_M"));
    assert_eq!(summary.context_length, Some(32768));
    assert_eq!(summary.embedding_length, Some(896));
    assert!(summary.has_chat_template);

    let bad_path = dir.path().join("bad.gguf");
    fs::write(&bad_path, b"NOT_GGUF_DATA").unwrap();
    assert_eq!(
        probe_gguf_header(&bad_path).unwrap_err().code,
        ModelErrorCode::InvalidModel
    );
}

#[test]
fn registry_imports_filters_reads_assets_and_blocks_traversal() {
    let app_dir = tempfile::tempdir().unwrap();
    let src_dir = tempfile::tempdir().unwrap();

    // Create an ONNX directory model with external data + tokenizer + config + disallowed binary
    let onnx_dir = src_dir.path().join("bge-small");
    fs::create_dir_all(&onnx_dir).unwrap();
    fs::write(onnx_dir.join("model.onnx"), b"fake-onnx-graph").unwrap();
    fs::write(onnx_dir.join("model.onnx_data"), b"external-weights").unwrap();
    fs::write(onnx_dir.join("tokenizer.json"), r#"{"version":"1.0"}"#).unwrap();
    fs::write(onnx_dir.join("config.json"), r#"{"hidden_size":384}"#).unwrap();
    fs::write(onnx_dir.join("secret.exe"), b"MZ").unwrap();

    let mut registry = ModelRegistry::load_or_init(app_dir.path().to_path_buf()).unwrap();
    let record = registry
        .import_path(
            &onnx_dir,
            ModelImportMode::Reference,
            None,
            Some(vec!["I18N-Align".into(), "i18n-align".into(), " ".into()]),
        )
        .expect("import onnx dir");

    assert_eq!(record.format, ModelFormat::Onnx);
    assert_eq!(record.name, "bge-small");
    assert_eq!(record.tags, vec!["i18n-align"]);
    assert!(record.is_directory);
    assert!(record.capabilities.contains(&ModelCapability::Tensor));
    assert!(record.capabilities.contains(&ModelCapability::Tokenizer));
    assert_eq!(record.assets, vec!["config.json", "tokenizer.json"]);
    assert!(record.onnx.as_ref().unwrap().has_external_data);
    assert!(record.onnx.as_ref().unwrap().has_tokenizer);

    // Safe asset reading works; traversal & disallowed extensions fail.
    let cfg = registry
        .read_asset_text(&record.model_id, "config.json")
        .unwrap();
    assert!(cfg.contains("384"));
    assert_eq!(
        registry
            .read_asset_text(&record.model_id, "../outside.json")
            .unwrap_err()
            .code,
        ModelErrorCode::InvalidInput
    );
    assert_eq!(
        registry
            .read_asset_text(&record.model_id, "secret.exe")
            .unwrap_err()
            .code,
        ModelErrorCode::InvalidInput
    );

    // Persistence roundtrip + filtering
    let reloaded = ModelRegistry::load_or_init(app_dir.path().to_path_buf()).unwrap();
    let filtered = reloaded.list(Some(&ModelListFilter {
        format: Some(ModelFormat::Onnx),
        capability: Some(ModelCapability::Tokenizer),
        tag: Some("I18N-ALIGN".into()),
    }));
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].model_id, record.model_id);
}

#[test]
fn registry_detects_missing_reference_relinks_and_separates_managed_removal() {
    let app_dir = tempfile::tempdir().unwrap();
    let src_dir = tempfile::tempdir().unwrap();

    let gguf_a = src_dir.path().join("model-a.gguf");
    let gguf_b = src_dir.path().join("model-b.gguf");
    fs::write(&gguf_a, build_synthetic_gguf_v3("bert", 1, 512, 768, false)).unwrap();
    fs::write(&gguf_b, build_synthetic_gguf_v3("qwen2", 15, 8192, 896, true)).unwrap();

    let mut registry = ModelRegistry::load_or_init(app_dir.path().to_path_buf()).unwrap();
    let ref_model = registry
        .import_path(&gguf_a, ModelImportMode::Reference, None, None)
        .unwrap();
    assert_eq!(ref_model.capabilities, vec![ModelCapability::Embedding]);

    // Update metadata
    let updated = registry
        .update_meta(
            &ref_model.model_id,
            ModelMetaPatch {
                name: Some("My Aligner".into()),
                tags: Some(vec!["align".into()]),
            },
        )
        .unwrap();
    assert_eq!(updated.name, "My Aligner");

    let invalid = ModelMetaPatch {
        name: Some("Rejected rename".into()),
        tags: Some(vec!["x".repeat(65)]),
    };
    assert_eq!(
        registry.update_meta(&ref_model.model_id, invalid).unwrap_err().code,
        ModelErrorCode::InvalidInput
    );
    assert_eq!(registry.get(&ref_model.model_id).unwrap(), updated);

    // Delete original file -> live status becomes Missing
    fs::remove_file(&gguf_a).unwrap();
    assert_eq!(
        registry.get(&ref_model.model_id).unwrap().status,
        ModelStatus::Missing
    );

    // Relink to gguf_b -> Ready with updated GGUF metadata
    let relinked = registry.relink(&ref_model.model_id, &gguf_b).unwrap();
    assert_eq!(relinked.status, ModelStatus::Ready);
    assert_eq!(relinked.name, updated.name);
    assert_eq!(
        relinked.gguf.as_ref().unwrap().architecture.as_deref(),
        Some("qwen2")
    );

    // Remove reference model must NOT delete user's gguf_b
    registry.remove(&ref_model.model_id).unwrap();
    assert!(gguf_b.exists());

    // Managed import copies into app_dir/blobs/<id> and removal cleans up the copy
    let managed = registry
        .import_path(&gguf_b, ModelImportMode::Managed, None, None)
        .unwrap();
    let resolved = registry.resolve_files(&managed.model_id).unwrap();
    let canonical_app_dir = app_dir.path().canonicalize().unwrap();
    assert!(resolved.entry_path.starts_with(&canonical_app_dir));
    let blob_dir = resolved.root_dir;
    assert!(blob_dir.exists());

    registry.remove(&managed.model_id).unwrap();
    assert!(!blob_dir.exists());
    assert!(gguf_b.exists());
}

#[test]
fn nested_tokenizer_selection_is_stable_after_reloading_and_prefers_root() {
    let app = tempfile::tempdir().unwrap();
    let source = tempfile::tempdir().unwrap();
    fs::write(source.path().join("model.onnx"), b"graph").unwrap();
    for folder in ["b", "a", "a/deeper"] {
        let dir = source.path().join(folder);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("Tokenizer.JSON"), b"{}").unwrap();
    }
    let mut registry = ModelRegistry::load_or_init(app.path().to_owned()).unwrap();
    let model = registry.import_path(source.path(), ModelImportMode::Reference, None, None).unwrap();
    assert!(model.capabilities.contains(&ModelCapability::Tokenizer));
    assert!(model.capabilities.contains(&ModelCapability::Embedding));
    let mut reloaded = ModelRegistry::load_or_init(app.path().to_owned()).unwrap();
    let files = reloaded.resolve_files(&model.model_id).unwrap();
    assert_eq!(files.tokenizer_path, Some(source.path().join("a/Tokenizer.JSON").canonicalize().unwrap()));

    let root_tokenizer = source.path().join("tokenizer.json");
    fs::write(&root_tokenizer, b"{}").unwrap();
    reloaded.relink(&model.model_id, source.path()).unwrap();
    assert_eq!(
        reloaded.resolve_files(&model.model_id).unwrap().tokenizer_path,
        Some(root_tokenizer.canonicalize().unwrap())
    );
}

#[cfg(unix)]
#[test]
fn tokenizer_resolution_rechecks_directories_and_files_after_import() {
    use std::os::unix::fs::symlink;

    let app = tempfile::tempdir().unwrap();
    let source = tempfile::tempdir().unwrap();
    let nested = source.path().join("nested");
    let outside = app.path().join("outside");
    fs::create_dir(&nested).unwrap();
    fs::write(nested.join("tokenizer.json"), b"{}").unwrap();
    fs::write(source.path().join("model.onnx"), b"graph").unwrap();
    let mut registry = ModelRegistry::load_or_init(app.path().to_owned()).unwrap();
    let model = registry.import_path(source.path(), ModelImportMode::Reference, None, None).unwrap();
    fs::rename(&nested, &outside).unwrap();
    symlink(&outside, &nested).unwrap();
    assert!(registry.resolve_files(&model.model_id).is_err());
    fs::remove_file(&nested).unwrap();
    fs::create_dir(&nested).unwrap();
    symlink(outside.join("tokenizer.json"), nested.join("tokenizer.json")).unwrap();
    assert!(registry.resolve_files(&model.model_id).is_err());
}

#[test]
fn registry_isolates_unreadable_or_unsupported_data_without_overwriting_it() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("registry.json");
    let source = dir.path().join("model.onnx");
    fs::write(&source, b"graph").unwrap();
    for raw in ["{", r#"{"version":2,"entries":[]}"#] {
        fs::write(&path, raw).unwrap();
        let error = ModelRegistry::load_or_init(dir.path().to_owned()).err().unwrap();
        let mut registry = ModelRegistry::unavailable(error.clone());
        assert_eq!(registry.ensure_available(), Err(error.clone()));
        assert_eq!(
            registry.import_path(&source, ModelImportMode::Managed, None, None).unwrap_err(),
            error
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), raw);
        assert!(!dir.path().join("blobs").exists());
    }
}

#[test]
fn registry_rejects_invalid_ids_and_managed_paths_and_rechecks_before_removal() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("registry.json");
    let source = dir.path().join("model.onnx");
    fs::write(&source, b"graph").unwrap();
    let mut registry = ModelRegistry::load_or_init(dir.path().to_owned()).unwrap();
    let record = registry.import_path(&source, ModelImportMode::Managed, None, None).unwrap();
    let saved = fs::read(&path).unwrap();
    let original: serde_json::Value = serde_json::from_slice(&saved).unwrap();
    let mut invalid_id = original.clone();
    invalid_id["entries"][0]["record"]["modelId"] = "../outside".into();
    let mut duplicate = original.clone();
    duplicate["entries"].as_array_mut().unwrap().push(original["entries"][0].clone());
    let mut invalid_path = original;
    invalid_path["entries"][0]["entryPath"] = serde_json::json!(source);
    for invalid in [invalid_id, duplicate, invalid_path] {
        fs::write(&path, invalid.to_string()).unwrap();
        assert!(ModelRegistry::load_or_init(dir.path().to_owned()).is_err());
    }
    fs::write(&path, &saved).unwrap();
    let mut registry = ModelRegistry::load_or_init(dir.path().to_owned()).unwrap();
    let blob = registry.resolve_files(&record.model_id).unwrap().root_dir;
    let moved = dir.path().join("moved");
    fs::rename(&blob, &moved).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&moved, &blob).unwrap();
    #[cfg(not(unix))]
    fs::write(&blob, b"unexpected file").unwrap();
    assert!(registry.remove(&record.model_id).is_err());
    assert_eq!(fs::read(path).unwrap(), saved);
    assert!(moved.join("model.onnx").exists());
    assert!(source.exists());
}

#[test]
fn onnx_signatures_survive_import_relink_and_legacy_registry_reload() {
    use super::metadata::TensorDType;

    let app = tempfile::tempdir().unwrap();
    let src = tempfile::tempdir().unwrap();
    let path = src.path().join("model.onnx");
    let mut registry = ModelRegistry::load_or_init(app.path().to_owned()).unwrap();

    // A truncated length is not a reason to reject an otherwise registrable file.
    fs::write(&path, [0x3a, 0xff, 0xff]).unwrap();
    let legacy = registry.import_path(&path, ModelImportMode::Reference, None, None).unwrap();
    assert!(legacy.onnx.unwrap().inputs.is_empty());

    // GraphProto with a skipped initializer, x: f32[NN,3] and y: i64[3].
    let mut bytes = vec![0x3a, 0xab, 0x08, 0x2a, 0x80, 0x08];
    bytes.resize(1030, 0);
    bytes.extend_from_slice(&[
        0x5a, 21, 10, 1, b'x', 18, 16, 10, 14, 8, 1, 18, 10,
        10, 4, 18, 2, b'N', b'N', 10, 2, 8, 3,
        0x62, 15, 10, 1, b'y', 18, 10, 10, 8, 8, 7, 18, 4, 10, 2, 8, 3,
    ]);
    fs::write(&path, bytes).unwrap();
    let mut registry = ModelRegistry::load_or_init(app.path().to_owned()).unwrap();
    let summary = registry.get(&legacy.model_id).unwrap().onnx.unwrap();
    assert_eq!(summary.inputs[0].name, "x");
    assert_eq!(summary.inputs[0].dtype, TensorDType::F32);
    assert_eq!(summary.inputs[0].dims, [None, Some(3)]);
    assert_eq!(summary.outputs[0].name, "y");
    assert_eq!(summary.outputs[0].dtype, TensorDType::I64);
    assert_eq!(summary.outputs[0].dims, [Some(3)]);
    let file = registry.relink(&legacy.model_id, &path).unwrap();
    let folder = registry.import_path(src.path(), ModelImportMode::Reference, None, None).unwrap();
    assert_eq!(file.onnx, folder.onnx);
    assert_eq!(folder.onnx.unwrap(), summary);
}
