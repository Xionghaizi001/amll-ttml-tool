use serde::{Deserialize, Serialize};

pub const MAX_TENSOR_PACKET_BYTES: usize = 256 * 1024 * 1024;
pub const MAX_TENSOR_HEADER_BYTES: usize = 1024 * 1024;
pub const MAX_TENSORS_PER_PACKET: usize = 256;
pub const MAX_TENSOR_RANK: usize = 16;
pub const MAX_MODEL_ASSET_BYTES: usize = 16 * 1024 * 1024;

pub const DEFAULT_MAX_TENSOR_SESSIONS: usize = 4;
pub const DEFAULT_MAX_TEXT_SESSIONS: usize = 1;
pub const DEFAULT_IDLE_UNLOAD_MS: u64 = 300_000;

pub const ALLOWED_ASSET_EXTENSIONS: &[&str] = &[
    "json", "txt", "vocab", "merges", "model", "spm", "tiktoken",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModelFormat {
    Onnx,
    Gguf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModelCapability {
    Tensor,
    TextGeneration,
    Embedding,
    Tokenizer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModelImportMode {
    Reference,
    Managed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModelStatus {
    Ready,
    Missing,
    Invalid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExecutionProvider {
    Auto,
    #[serde(rename = "directml")]
    DirectMl,
    #[serde(rename = "coreml")]
    CoreMl,
    Cuda,
    Vulkan,
    Cpu,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TensorDType {
    F32,
    F16,
    I64,
    I32,
    U8,
    Bool,
}

impl TensorDType {
    #[must_use]
    pub const fn byte_size(self) -> usize {
        match self {
            Self::F32 | Self::I32 => 4,
            Self::F16 => 2,
            Self::I64 => 8,
            Self::U8 | Self::Bool => 1,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TensorSpec {
    pub name: String,
    pub dtype: TensorDType,
    /// `None` represents a dynamic/symbolic dimension in the model graph.
    pub dims: Vec<Option<usize>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnnxModelSummary {
    pub inputs: Vec<TensorSpec>,
    pub outputs: Vec<TensorSpec>,
    pub has_external_data: bool,
    pub has_tokenizer: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GgufModelSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub architecture: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embedding_length: Option<u32>,
    pub has_chat_template: bool,
}

/// Public model snapshot exposed to frontend and plugins.
/// Host filesystem absolute paths must never appear in this structure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRecord {
    pub model_id: String,
    pub name: String,
    pub format: ModelFormat,
    pub capabilities: Vec<ModelCapability>,
    pub tags: Vec<String>,
    pub import_mode: ModelImportMode,
    pub is_directory: bool,
    pub total_bytes: u64,
    pub status: ModelStatus,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    pub assets: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub onnx: Option<OnnxModelSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gguf: Option<GgufModelSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    pub available: bool,
    pub supported_formats: Vec<ModelFormat>,
    pub supported_capabilities: Vec<ModelCapability>,
    pub providers: Vec<ExecutionProvider>,
    pub default_provider: ExecutionProvider,
}
