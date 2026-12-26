use std::path::Path;

use serde::Deserialize;

use super::error::{ModelError, ModelErrorCode};
use super::inference::{
    EmbedRequest, TextGenerateChunk, TextGenerateRequest, TextGenerateResult, TokenizeOptions,
    TokenizeResult,
};
use super::metadata::{ExecutionProvider, ModelCapability, ModelFormat, TensorSpec};
use super::packet::TensorData;
use super::session_manager::RequestCancellation;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TensorSessionOptions {
    pub provider: Option<ExecutionProvider>,
    pub intra_threads: Option<usize>,
    pub inter_threads: Option<usize>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSessionOptions {
    pub provider: Option<ExecutionProvider>,
    pub context_length: Option<u32>,
    pub gpu_layers: Option<u32>,
    pub threads: Option<usize>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingSessionOptions {
    pub provider: Option<ExecutionProvider>,
    pub threads: Option<usize>,
}

/// Resolved, host-validated model file paths passed strictly inside Rust.
#[derive(Debug, Clone)]
pub struct ResolvedModelFiles {
    pub entry_path: std::path::PathBuf,
    pub root_dir: std::path::PathBuf,
    pub tokenizer_path: Option<std::path::PathBuf>,
}

pub trait TokenizerHandle: Send + Sync {
    /// Encodes UTF-8 text into model token IDs and attention mask.
    ///
    /// # Errors
    /// Returns `ModelError` if tokenization fails.
    fn encode(&self, text: &str, options: TokenizeOptions) -> Result<TokenizeResult, ModelError>;

    /// Decodes token IDs back into UTF-8 text.
    ///
    /// # Errors
    /// Returns `ModelError` if detokenization fails.
    fn decode(&self, ids: &[i32], skip_special_tokens: bool) -> Result<String, ModelError>;
}

pub trait TensorSession: Send + Sync {
    fn inputs(&self) -> &[TensorSpec];
    fn outputs(&self) -> &[TensorSpec];

    /// Runs one synchronous tensor inference pass (invoked on a blocking pool).
    ///
    /// # Errors
    /// Returns `ModelError` on input mismatch or runtime execution failure.
    fn run(&self, inputs: Vec<TensorData>) -> Result<Vec<TensorData>, ModelError>;

    fn run_cancellable(
        &self,
        inputs: Vec<TensorData>,
        cancel: &RequestCancellation,
    ) -> Result<Vec<TensorData>, ModelError> {
        cancel.check()?;
        self.run(inputs)
    }

    fn tokenizer(&self) -> Option<&dyn TokenizerHandle> {
        None
    }
}

pub trait TextGenerationSession: Send + Sync {
    fn context_length(&self) -> u32;

    fn is_healthy(&self) -> bool {
        true
    }

    /// Counts tokens for a prompt string under the active model's tokenizer.
    ///
    /// # Errors
    /// Returns `ModelError` if counting fails.
    fn count_tokens(&self, text: &str) -> Result<u32, ModelError>;

    /// Generates text, invoking `on_chunk` per streamed increment.
    /// Returning `false` from `on_chunk` cancels generation early.
    ///
    /// # Errors
    /// Returns `ModelError` on context overflow, cancellation, or runtime error.
    fn generate(
        &self,
        request: &TextGenerateRequest,
        on_chunk: &mut dyn FnMut(TextGenerateChunk) -> bool,
    ) -> Result<TextGenerateResult, ModelError>;

    fn generate_cancellable(
        &self,
        request: &TextGenerateRequest,
        on_chunk: &mut dyn FnMut(TextGenerateChunk) -> bool,
        cancel: &RequestCancellation,
    ) -> Result<TextGenerateResult, ModelError> {
        cancel.check()?;
        self.generate(request, on_chunk)
    }
}

pub trait EmbeddingSession: Send + Sync {
    fn dimensions(&self) -> usize;

    fn is_healthy(&self) -> bool {
        true
    }

    /// Embeds a batch of strings, returning a `[batch, dimensions]` `f32` tensor.
    ///
    /// # Errors
    /// Returns `ModelError` on invalid input or inference failure.
    fn embed(&self, request: &EmbedRequest) -> Result<TensorData, ModelError>;

    fn embed_cancellable(
        &self,
        request: &EmbedRequest,
        cancel: &RequestCancellation,
    ) -> Result<TensorData, ModelError> {
        cancel.check()?;
        self.embed(request)
    }
}

/// Pluggable inference backend abstraction (e.g. `ort` for ONNX, `llama.cpp` sidecar for GGUF).
pub trait ModelBackend: Send + Sync {
    fn name(&self) -> &'static str;

    /// Whether the backend runtime is present, independent of any specific model.
    fn is_available(&self) -> bool {
        true
    }

    fn supported_formats(&self) -> &'static [ModelFormat];
    fn supported_capabilities(&self) -> &'static [ModelCapability];
    fn supported_providers(&self) -> Vec<ExecutionProvider>;

    /// Probes model metadata from disk without necessarily keeping a session alive.
    ///
    /// # Errors
    /// Returns `ModelError` if the model file is unreadable or malformed.
    fn supports_path(&self, _path: &Path, format: ModelFormat) -> bool {
        self.supported_formats().contains(&format)
    }

    /// Opens a tensor inference session.
    ///
    /// # Errors
    /// Defaults to `CapabilityMismatch` for backends that do not provide tensor sessions.
    fn open_tensor_session(
        &self,
        _files: &ResolvedModelFiles,
        _options: &TensorSessionOptions,
    ) -> Result<Box<dyn TensorSession>, ModelError> {
        Err(ModelError::new(
            ModelErrorCode::CapabilityMismatch,
            format!("backend '{}' does not support tensor sessions", self.name()),
        ))
    }

    /// Opens a text generation session.
    ///
    /// # Errors
    /// Defaults to `CapabilityMismatch` for backends that do not provide text generation.
    fn open_text_session(
        &self,
        _files: &ResolvedModelFiles,
        _options: &TextSessionOptions,
    ) -> Result<Box<dyn TextGenerationSession>, ModelError> {
        Err(ModelError::new(
            ModelErrorCode::CapabilityMismatch,
            format!(
                "backend '{}' does not support text generation sessions",
                self.name()
            ),
        ))
    }

    /// Opens an embedding session.
    ///
    /// # Errors
    /// Defaults to `CapabilityMismatch` for backends that do not provide embeddings.
    fn open_embedding_session(
        &self,
        _files: &ResolvedModelFiles,
        _options: &EmbeddingSessionOptions,
    ) -> Result<Box<dyn EmbeddingSession>, ModelError> {
        Err(ModelError::new(
            ModelErrorCode::CapabilityMismatch,
            format!(
                "backend '{}' does not support embedding sessions",
                self.name()
            ),
        ))
    }
}
