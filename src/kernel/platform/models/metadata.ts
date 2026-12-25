export const MAX_TENSOR_PACKET_BYTES = 256 * 1024 * 1024;
export const MAX_TENSOR_HEADER_BYTES = 1024 * 1024;
export const MAX_TENSORS_PER_PACKET = 256;
export const MAX_TENSOR_RANK = 16;
export const MAX_MODEL_ASSET_BYTES = 16 * 1024 * 1024;

export const DEFAULT_MAX_TENSOR_SESSIONS = 4;
export const DEFAULT_MAX_TEXT_SESSIONS = 1;
export const DEFAULT_IDLE_UNLOAD_MS = 300_000;

export const ALLOWED_MODEL_ASSET_EXTENSIONS = [
	"json",
	"txt",
	"vocab",
	"merges",
	"model",
	"spm",
	"tiktoken",
] as const;

export type ModelFormat = "onnx" | "gguf";

export type ModelCapability =
	| "tensor"
	| "text-generation"
	| "embedding"
	| "tokenizer";

export type ModelImportMode = "reference" | "managed";

export type ModelStatus = "ready" | "missing" | "invalid";

export type ExecutionProvider =
	| "auto"
	| "directml"
	| "coreml"
	| "cuda"
	| "vulkan"
	| "cpu";

export type TensorDType = "f32" | "f16" | "i64" | "i32" | "u8" | "bool";

export interface TensorSpec {
	readonly name: string;
	readonly dtype: TensorDType;
	/** `null` represents a dynamic/symbolic dimension in the model graph. */
	readonly dims: readonly (number | null)[];
}

export interface OnnxModelSummary {
	readonly inputs: readonly TensorSpec[];
	readonly outputs: readonly TensorSpec[];
	readonly hasExternalData: boolean;
	readonly hasTokenizer: boolean;
}

export interface GgufModelSummary {
	readonly architecture?: string;
	readonly quantization?: string;
	readonly contextLength?: number;
	readonly embeddingLength?: number;
	readonly hasChatTemplate: boolean;
}

/**
 * Public model snapshot exposed to frontend and plugins.
 * Host filesystem absolute paths must never appear in this structure.
 */
export interface ModelRecord {
	readonly modelId: string;
	readonly name: string;
	readonly format: ModelFormat;
	readonly capabilities: readonly ModelCapability[];
	readonly tags: readonly string[];
	readonly importMode: ModelImportMode;
	readonly isDirectory: boolean;
	readonly totalBytes: number;
	readonly status: ModelStatus;
	readonly createdAtMs: number;
	readonly updatedAtMs: number;
	readonly assets: readonly string[];
	readonly onnx?: OnnxModelSummary;
	readonly gguf?: GgufModelSummary;
}

export interface ModelRuntimeInfo {
	readonly available: boolean;
	readonly supportedFormats: readonly ModelFormat[];
	readonly supportedCapabilities: readonly ModelCapability[];
	readonly providers: readonly ExecutionProvider[];
	readonly defaultProvider: ExecutionProvider;
}
