use std::{sync::Arc, time::Duration};

use super::{
    error::{ModelError, ModelErrorCode},
    llama_backend::{
        LlamaCppBackend, LlamaProcessSpawner, LlamaServerProcess, LlamaServerSpawnSpec,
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
