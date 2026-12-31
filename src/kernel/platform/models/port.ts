import type {
	EmbeddingSessionOptions,
	EmbedRequest,
	EmbedResult,
	ModelImportPromptOptions,
	ModelListFilter,
	ModelRecord,
	ModelRuntimeInfo,
	NamedTensor,
	TensorSessionOptions,
	TensorSpec,
	TextGenerateChunk,
	TextGenerateRequest,
	TextGenerateResult,
	TextSessionOptions,
	TokenizeOptions,
	TokenizeResult,
} from "@amll-ttml-tool/plugin-api";
import type { ModelResult } from "./errors";

export type {
	EmbeddingSessionOptions,
	ModelImportPromptOptions,
	ModelListFilter,
	TensorSessionOptions,
	TextSessionOptions,
} from "@amll-ttml-tool/plugin-api";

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
	/** Host settings only. Counts include all owners, keyed by model ID. */
	getResidentCounts(): Promise<ModelResult<Record<string, number>>>;
	unloadModel(modelId: string): Promise<ModelResult<number>>;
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
