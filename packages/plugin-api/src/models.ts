import type { JsonValue } from "./types";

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

export type TensorDataByDType = {
	f32: Float32Array;
	f16: Uint16Array;
	i64: BigInt64Array;
	i32: Int32Array;
	u8: Uint8Array;
	bool: Uint8Array;
};

export type TensorValue<D extends TensorDType = TensorDType> = {
	readonly dtype: D;
	readonly dims: readonly number[];
	readonly data: TensorDataByDType[D];
};

export type NamedTensor = {
	[D in TensorDType]: TensorValue<D> & { readonly name: string };
}[TensorDType];

export type TextChatRole = "system" | "user" | "assistant";

export interface TextChatMessage {
	readonly role: TextChatRole;
	readonly content: string;
}

export type TextGenerateMode =
	| { readonly kind: "chat"; readonly messages: readonly TextChatMessage[] }
	| { readonly kind: "complete"; readonly prompt: string };

export type TextResponseFormat =
	| { readonly type: "text" }
	| { readonly type: "json_object" }
	| {
			readonly type: "json_schema";
			readonly schema: JsonValue;
			readonly name?: string;
	  };

export interface TextGenerateRequest {
	readonly mode: TextGenerateMode;
	readonly maxTokens?: number;
	readonly temperature?: number;
	readonly topP?: number;
	readonly topK?: number;
	readonly repeatPenalty?: number;
	readonly seed?: number;
	readonly stop?: readonly string[];
	readonly responseFormat?: TextResponseFormat;
}

export interface TextGenerateChunk {
	readonly delta: string;
	readonly tokenCount: number;
}

export type TextGenerateFinishReason = "stop" | "length" | "cancelled";

export interface TextGenerateUsage {
	readonly promptTokens: number;
	readonly completionTokens: number;
}

export interface TextGenerateResult {
	readonly text: string;
	readonly finishReason: TextGenerateFinishReason;
	readonly usage: TextGenerateUsage;
}

export interface EmbedRequest {
	readonly texts: readonly string[];
	readonly normalize?: boolean;
}

export interface EmbedResult {
	readonly dimensions: number;
	readonly vectors: readonly Float32Array[];
}

export interface TokenizeOptions {
	readonly addSpecialTokens?: boolean;
}

export interface TokenizeResult {
	readonly ids: Int32Array;
	readonly attentionMask: Uint8Array;
	readonly tokens?: readonly string[];
}

export interface ModelListFilter {
	readonly format?: ModelFormat;
	readonly capability?: ModelCapability;
	readonly tag?: string;
}

export interface ModelImportPromptOptions {
	readonly kind?: "file" | "directory";
	readonly importMode?: ModelImportMode;
	readonly suggestedName?: string;
	readonly suggestedTags?: readonly string[];
}

export interface TensorSessionOptions {
	readonly provider?: ExecutionProvider;
	readonly intraThreads?: number;
	readonly interThreads?: number;
}

export interface TextSessionOptions {
	readonly provider?: ExecutionProvider;
	readonly contextLength?: number;
	readonly gpuLayers?: number;
	readonly threads?: number;
}

export interface EmbeddingSessionOptions {
	readonly provider?: ExecutionProvider;
	readonly threads?: number;
}
