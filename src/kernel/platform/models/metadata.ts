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

export type {
	ModelFormat,
	ModelCapability,
	ModelImportMode,
	ModelStatus,
	ExecutionProvider,
	TensorDType,
	TensorSpec,
	OnnxModelSummary,
	GgufModelSummary,
	ModelRecord,
	ModelRuntimeInfo,
} from "@amll-ttml-tool/plugin-api";
