import type {
	EmbeddingSessionOptions,
	EmbedRequest,
	EmbedResult,
	HostResult,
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

export interface TrustedJsTensorSessionV0 {
	readonly sessionId: string;
	readonly modelId: string;
	readonly inputs: readonly TensorSpec[];
	readonly outputs: readonly TensorSpec[];
	readonly hasTokenizer: boolean;
	run(
		inputs: readonly NamedTensor[],
		options?: { readonly signal?: AbortSignal },
	): Promise<HostResult<NamedTensor[]>>;
	tokenize?(
		text: string,
		options?: TokenizeOptions,
	): Promise<HostResult<TokenizeResult>>;
	detokenize?(
		ids: Int32Array | readonly number[],
		options?: { readonly skipSpecialTokens?: boolean },
	): Promise<HostResult<string>>;
	readAssetText(relativePath: string): Promise<HostResult<string>>;
	dispose(): Promise<void>;
}

export interface TrustedJsTextGenerationSessionV0 {
	readonly sessionId: string;
	readonly modelId: string;
	readonly contextLength: number;
	countTokens(text: string): Promise<HostResult<number>>;
	generate(
		request: TextGenerateRequest,
		options?: {
			readonly onChunk?: (chunk: TextGenerateChunk) => void;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
		},
	): Promise<HostResult<TextGenerateResult>>;
	dispose(): Promise<void>;
}

export interface TrustedJsEmbeddingSessionV0 {
	readonly sessionId: string;
	readonly modelId: string;
	readonly dimensions: number;
	embed(
		request: EmbedRequest,
		options?: { readonly signal?: AbortSignal },
	): Promise<HostResult<EmbedResult>>;
	dispose(): Promise<void>;
}

/** Requires models.inference. Sessions belong to this activation and are
 * released on unload. Model failures include the original code in error.data.modelCode. */
export interface TrustedJsModelsV0 {
	getRuntimeInfo(): Promise<HostResult<ModelRuntimeInfo>>;
	list(filter?: ModelListFilter): Promise<HostResult<ModelRecord[]>>;
	/** Shows the native picker. Cancelling the picker returns a successful null. */
	promptImport(
		options?: ModelImportPromptOptions,
	): Promise<HostResult<ModelRecord | null>>;
	openTensorSession(
		modelId: string,
		options?: TensorSessionOptions,
	): Promise<HostResult<TrustedJsTensorSessionV0>>;
	openTextSession(
		modelId: string,
		options?: TextSessionOptions,
	): Promise<HostResult<TrustedJsTextGenerationSessionV0>>;
	openEmbeddingSession(
		modelId: string,
		options?: EmbeddingSessionOptions,
	): Promise<HostResult<TrustedJsEmbeddingSessionV0>>;
}
