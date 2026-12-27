use std::{sync::Arc, time::Duration};

use super::{
    engine::{ModelBackend, ResolvedModelFiles, TextSessionOptions},
    error::{ModelError, ModelErrorCode},
    llama_backend::{
        LlamaCppBackend, LlamaProcessSpawner, LlamaServerProcess, LlamaServerSpawnSpec,
        build_llama_server_args, detected_providers,
    },
    metadata::{ExecutionProvider, ModelCapability, ModelFormat},
    session_manager::{ModelSessionManager, SessionBudget},
};

struct ProbeOnlySpawner(bool);

impl LlamaProcessSpawner for ProbeOnlySpawner {
    fn is_available(&self) -> bool {
        self.0
    }

    fn spawn(&self, _: &LlamaServerSpawnSpec) -> Result<Box<dyn LlamaServerProcess>, ModelError> {
        panic!("runtime discovery must not launch a server")
    }
}

#[test]
fn llama_probe_requires_managed_path_and_reports_enumerated_devices() {
    let backend = LlamaCppBackend::from_path("llama-server".into());
    assert!(!backend.is_available());
    assert_eq!(
        detected_providers("Available devices:\n  (none)"),
        [ExecutionProvider::Cpu]
    );
    assert_eq!(
        detected_providers(
            "CUDA: loaded\nAvailable devices:\n  CUDA0: A\n  CUDA1: B\n  Vulkan0: A"
        ),
        [
            ExecutionProvider::Cpu,
            ExecutionProvider::Cuda,
            ExecutionProvider::Vulkan
        ]
    );
}

#[test]
fn llama_retries_failed_offload_with_devices_disabled() {
    struct FailedLaunch;

    impl LlamaProcessSpawner for FailedLaunch {
        fn is_available(&self) -> bool {
            true
        }

        fn spawn(
            &self,
            spec: &LlamaServerSpawnSpec,
        ) -> Result<Box<dyn LlamaServerProcess>, ModelError> {
            if spec.gpu_layers == Some(0) {
                let args = build_llama_server_args(spec);
                assert!(
                    args.windows(2)
                        .any(|pair| pair[0] == "--device" && pair[1] == "none")
                );
                return Err(ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    "cpu retry",
                ));
            }
            Err(ModelError::new(
                ModelErrorCode::InvalidModel,
                "gpu initialization failed",
            ))
        }
    }
    let backend = LlamaCppBackend::with_spawner(Arc::new(FailedLaunch), Duration::ZERO);
    let files = ResolvedModelFiles {
        entry_path: "missing.gguf".into(),
        root_dir: ".".into(),
        tokenizer_path: None,
    };
    let error = backend
        .open_text_session(&files, &TextSessionOptions::default())
        .err()
        .unwrap();
    assert_eq!(error.message, "cpu retry");
}

fn manager(available: bool) -> ModelSessionManager {
    let backend =
        LlamaCppBackend::with_spawner(Arc::new(ProbeOnlySpawner(available)), Duration::ZERO);
    ModelSessionManager::new(vec![Arc::new(backend)], SessionBudget::default())
}

#[test]
fn missing_llama_server_is_excluded_from_discovery_and_selection() {
    let sessions = manager(false);
    let info = sessions.runtime_info();
    assert!(!info.available);
    assert_eq!(info.supported_formats.len(), 0);
    assert_eq!(info.supported_capabilities.len(), 0);
    assert_eq!(info.providers.len(), 0);
    let error = sessions
        .select_backend(ModelFormat::Gguf, ModelCapability::TextGeneration)
        .err()
        .expect("missing sidecar must prevent selection");
    assert_eq!(error.code, ModelErrorCode::UnsupportedPlatform);
}

#[test]
fn llama_server_presence_does_not_imply_gpu_support() {
    let info = manager(true).runtime_info();
    assert!(info.available);
    assert_eq!(info.supported_formats, [ModelFormat::Gguf]);
    assert!(
        info.supported_capabilities
            .contains(&ModelCapability::TextGeneration)
    );
    assert_eq!(info.providers, [ExecutionProvider::Cpu]);
}
