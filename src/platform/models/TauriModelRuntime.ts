import { Channel, invoke } from "@tauri-apps/api/core";
import {
	decodeTensorPacket,
	encodeTensorPacket,
	type HostEmbeddingSession,
	type HostTensorSession,
	type HostTextGenerationSession,
	type ModelErrorCode,
	type ModelResult,
	ModelRuntimeError,
	type ModelRuntimeInfo,
	type ModelRuntimePort,
	type ModelSessionOwner,
	type TextGenerateChunk,
	type TextGenerateResult,
} from "$/kernel/platform/models";
import { browserKeyValueStorage } from "$/platform/storage/BrowserKeyValueStorage";

const accelerationKey = "models.hardwareAcceleration";

export function getModelAcceleration(): boolean {
	return browserKeyValueStorage.getItem(accelerationKey) !== "false";
}

export function setModelAcceleration(enabled: boolean): void {
	const value = String(enabled);
	browserKeyValueStorage.setItem(accelerationKey, value);
	if (browserKeyValueStorage.getItem(accelerationKey) !== value)
		throw new Error("Failed to save model hardware acceleration preference");
}

async function result<T>(operation: () => Promise<T>): Promise<ModelResult<T>> {
	try {
		return { ok: true, value: await operation() };
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			typeof error.code === "string" &&
			"message" in error &&
			typeof error.message === "string"
		) {
			return {
				ok: false,
				error: { code: error.code as ModelErrorCode, message: error.message },
			};
		}
		return {
			ok: false,
			error: { code: "inference-failed", message: String(error) },
		};
	}
}

function command<T>(
	name: string,
	args?: Record<string, unknown>,
): Promise<ModelResult<T>> {
	return result(() => invoke<T>(name, args));
}

function inference<T>(
	owner: ModelSessionOwner,
	signal: AbortSignal | undefined,
	run: (requestId: string) => Promise<T>,
): Promise<ModelResult<T>> {
	return result(async () => {
		const cancelled = new ModelRuntimeError(
			"cancelled",
			"Model request cancelled",
		);
		if (signal?.aborted) throw cancelled;
		const requestId = crypto.randomUUID();
		if (!signal) return run(requestId);

		const abort = Promise.withResolvers<never>();
		const cancel = () => {
			abort.reject(cancelled);
			// The request may have finished or its owner may already be revoked.
			void invoke("models_cancel_request", { owner, requestId }).catch(
				() => {},
			);
		};
		signal.addEventListener("abort", cancel, { once: true });
		try {
			return await Promise.race([run(requestId), abort.promise]);
		} finally {
			signal.removeEventListener("abort", cancel);
		}
	});
}

function disposeSession(owner: ModelSessionOwner, sessionId: string) {
	return async () => {
		await invoke("models_close_session", { owner, sessionId });
	};
}

type TensorInfo = Pick<
	HostTensorSession,
	"sessionId" | "modelId" | "inputs" | "outputs" | "hasTokenizer"
>;

function tensorSession(
	owner: ModelSessionOwner,
	info: TensorInfo,
): HostTensorSession {
	const { sessionId, modelId } = info;
	const session: HostTensorSession = {
		...info,
		run: (inputs, options) =>
			inference(owner, options?.signal, async (requestId) => {
				const packet = await invoke<ArrayBuffer>(
					"models_run_tensor",
					encodeTensorPacket(inputs),
					{
						headers: {
							"x-amll-owner": owner,
							"x-amll-session-id": sessionId,
							"x-amll-request-id": requestId,
						},
					},
				);
				return decodeTensorPacket(packet);
			}),
		readAssetText: (relativePath) =>
			tauriModelRuntime.readModelAssetText(modelId, relativePath),
		dispose: disposeSession(owner, sessionId),
	};
	if (info.hasTokenizer) {
		session.tokenize = (text, options) =>
			result(async () => {
				const data = await invoke<{
					ids: number[];
					attentionMask: number[];
					tokens?: string[];
				}>("models_tokenize", { owner, sessionId, text, options });
				return {
					...data,
					ids: Int32Array.from(data.ids),
					attentionMask: Uint8Array.from(data.attentionMask),
				};
			});
		session.detokenize = (ids, options) =>
			command("models_detokenize", {
				owner,
				sessionId,
				ids: Array.from(ids),
				skipSpecialTokens: options?.skipSpecialTokens,
			});
	}
	return session;
}

type TextInfo = Pick<
	HostTextGenerationSession,
	"sessionId" | "modelId" | "contextLength"
>;

function textSession(
	owner: ModelSessionOwner,
	info: TextInfo,
): HostTextGenerationSession {
	const { sessionId } = info;
	return {
		...info,
		countTokens: (text) =>
			command("models_count_tokens", { owner, sessionId, text }),
		generate: (request, options) =>
			inference(owner, options?.signal, async (requestId) => {
				const onChunk = new Channel<TextGenerateChunk>();
				onChunk.onmessage = (chunk) => {
					if (!options?.signal?.aborted) options?.onChunk?.(chunk);
				};
				try {
					return await invoke<TextGenerateResult>("models_generate_text", {
						owner,
						sessionId,
						request,
						requestId,
						onChunk,
						timeoutMs: options?.timeoutMs,
					});
				} finally {
					onChunk.onmessage = () => {};
				}
			}),
		dispose: disposeSession(owner, sessionId),
	};
}

type EmbeddingInfo = Pick<
	HostEmbeddingSession,
	"sessionId" | "modelId" | "dimensions"
>;

function embeddingSession(
	owner: ModelSessionOwner,
	info: EmbeddingInfo,
): HostEmbeddingSession {
	const { sessionId } = info;
	return {
		...info,
		embed: (request, options) =>
			inference(owner, options?.signal, async (requestId) => {
				const packet = await invoke<ArrayBuffer>("models_embed", {
					owner,
					sessionId,
					request,
					requestId,
				});
				const [tensor, extra] = decodeTensorPacket(packet);
				if (
					extra ||
					tensor?.dtype !== "f32" ||
					tensor.dims.length !== 2 ||
					tensor.dims[0] !== request.texts.length ||
					(tensor.dims[0] > 0 && !tensor.dims[1])
				) {
					throw new ModelRuntimeError(
						"inference-failed",
						"Invalid embedding tensor",
					);
				}
				// The session may have a dynamic output width until the first batch.
				const dimensions = tensor.dims[1];
				const vectors = Array.from({ length: tensor.dims[0] }, (_, i) =>
					tensor.data.subarray(i * dimensions, (i + 1) * dimensions),
				);
				return { dimensions, vectors };
			}),
		dispose: disposeSession(owner, sessionId),
	};
}

export const tauriModelRuntime: ModelRuntimePort = {
	createOwner: () => command("models_create_owner"),
	async getRuntimeInfo() {
		const info = await invoke<ModelRuntimeInfo>("models_runtime_info");
		return getModelAcceleration() ? info : { ...info, defaultProvider: "cpu" };
	},
	listModels: (filter) => command("models_list", { filter }),
	getResidentCounts: () => command("models_resident_counts"),
	unloadModel: (modelId) => command("models_unload_model", { modelId }),
	getModel: (modelId) => command("models_get", { modelId }),
	promptImport: ({ kind, importMode, suggestedName, suggestedTags } = {}) =>
		command(kind === "directory" ? "models_import_dir" : "models_import_file", {
			options: { importMode, name: suggestedName, tags: suggestedTags },
		}),
	updateModelMeta: (modelId, patch) =>
		command("models_update_meta", { modelId, patch }),
	relinkModel: (modelId) => command("models_relink", { modelId }),
	removeModel: (modelId) => command("models_remove", { modelId }),
	readModelAssetText: (modelId, relativePath) =>
		command("models_read_asset", { modelId, relativePath }),
	openTensorSession: (owner, modelId, options) =>
		result(async () =>
			tensorSession(
				owner,
				await invoke<TensorInfo>("models_open_tensor_session", {
					owner,
					modelId,
					options: getModelAcceleration()
						? options
						: { ...options, provider: "cpu" },
				}),
			),
		),
	openTextSession: (owner, modelId, options) =>
		result(async () =>
			textSession(
				owner,
				await invoke<TextInfo>("models_open_text_session", {
					owner,
					modelId,
					options: getModelAcceleration()
						? options
						: { ...options, provider: "cpu", gpuLayers: 0 },
				}),
			),
		),
	openEmbeddingSession: (owner, modelId, options) =>
		result(async () =>
			embeddingSession(
				owner,
				await invoke<EmbeddingInfo>("models_open_embedding_session", {
					owner,
					modelId,
					options: getModelAcceleration()
						? options
						: { ...options, provider: "cpu" },
				}),
			),
		),
	async releaseOwnerSessions(owner) {
		await invoke("models_release_owner_sessions", { owner });
	},
};
