import type { ModelResult } from "./errors";
import type {
	EmbedRequest,
	EmbedResult,
	NamedTensor,
	TextGenerateChunk,
	TextGenerateRequest,
	TextGenerateResult,
	TokenizeOptions,
	TokenizeResult,
} from "./inference";
import type {
	ExecutionProvider,
	ModelCapability,
	ModelFormat,
	ModelImportMode,
	ModelRecord,
	ModelRuntimeInfo,
	TensorSpec,
} from "./metadata";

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

export interface HostTensorSession {
	readonly sessionId: string;
	readonly modelId: string;
	readonly inputs: readonly TensorSpec[];
	readonly outputs: readonly TensorSpec[];
	readonly hasTokenizer: boolean;
	run(
		inputs: readonly NamedTensor[],
		options?: { readonly signal?: AbortSignal },
	): Promise<ModelResult<NamedTensor[]>>;
	tokenize?(
		text: string,
		options?: TokenizeOptions,
	): Promise<ModelResult<TokenizeResult>>;
	detokenize?(
		ids: Int32Array | readonly number[],
		options?: { readonly skipSpecialTokens?: boolean },
	): Promise<ModelResult<string>>;
	readAssetText(relativePath: string): Promise<ModelResult<string>>;
	dispose(): Promise<void>;
}

export interface HostTextGenerationSession {
	readonly sessionId: string;
	readonly modelId: string;
	readonly contextLength: number;
	countTokens(text: string): Promise<ModelResult<number>>;
	generate(
		request: TextGenerateRequest,
		options?: {
			readonly onChunk?: (chunk: TextGenerateChunk) => void;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
		},
	): Promise<ModelResult<TextGenerateResult>>;
	dispose(): Promise<void>;
}

export interface HostEmbeddingSession {
	readonly sessionId: string;
	readonly modelId: string;
	readonly dimensions: number;
	embed(
		request: EmbedRequest,
		options?: { readonly signal?: AbortSignal },
	): Promise<ModelResult<EmbedResult>>;
	dispose(): Promise<void>;
}

/** Host-only credential issued once per activation. Never pass it to plugin code. */
export type ModelSessionOwner = string & {
	readonly __modelSessionOwner: unique symbol;
};

export interface ModelRuntimePort {
	createOwner(): Promise<ModelResult<ModelSessionOwner>>;
	getRuntimeInfo(): Promise<ModelRuntimeInfo>;
	listModels(filter?: ModelListFilter): Promise<ModelResult<ModelRecord[]>>;
	getModel(modelId: string): Promise<ModelResult<ModelRecord>>;
	promptImport(
		options?: ModelImportPromptOptions,
	): Promise<ModelResult<ModelRecord | null>>;
	updateModelMeta(
		modelId: string,
		patch: { readonly name?: string; readonly tags?: readonly string[] },
	): Promise<ModelResult<ModelRecord>>;
	relinkModel(modelId: string): Promise<ModelResult<ModelRecord | null>>;
	removeModel(modelId: string): Promise<ModelResult<null>>;
	readModelAssetText(
		modelId: string,
		relativePath: string,
	): Promise<ModelResult<string>>;
	openTensorSession(
		owner: ModelSessionOwner,
		modelId: string,
		options?: TensorSessionOptions,
	): Promise<ModelResult<HostTensorSession>>;
	openTextSession(
		owner: ModelSessionOwner,
		modelId: string,
		options?: TextSessionOptions,
	): Promise<ModelResult<HostTextGenerationSession>>;
	openEmbeddingSession(
		owner: ModelSessionOwner,
		modelId: string,
		options?: EmbeddingSessionOptions,
	): Promise<ModelResult<HostEmbeddingSession>>;
	/** Revokes this owner, including any pending opens. Reactivation needs a new credential. */
	releaseOwnerSessions(owner: ModelSessionOwner): Promise<void>;
}
