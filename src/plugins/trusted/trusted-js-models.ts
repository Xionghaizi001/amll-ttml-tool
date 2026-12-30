import type { HostResult, PluginErrorCode } from "@amll-ttml-tool/plugin-api";
import type {
	TrustedJsEmbeddingSessionV0,
	TrustedJsModelsV0,
	TrustedJsTensorSessionV0,
	TrustedJsTextGenerationSessionV0,
} from "@amll-ttml-tool/plugin-sdk-js";
import type {
	ModelErrorCode,
	ModelResult,
	ModelRuntimePort,
	ModelSessionOwner,
} from "$/kernel/platform/models";

const pluginCodes = {
	"unsupported-platform": "permission-denied",
	"permission-denied": "permission-denied",
	"model-not-found": "not-found",
	"session-not-found": "not-found",
	"file-missing": "not-found",
	"invalid-model": "invalid-params",
	"capability-mismatch": "invalid-params",
	"invalid-input": "invalid-params",
	"context-overflow": "payload-too-large",
	"payload-too-large": "payload-too-large",
	"resource-limit": "limit-exceeded",
	timeout: "timeout",
	cancelled: "cancelled",
	"inference-failed": "internal",
} satisfies Record<ModelErrorCode, PluginErrorCode>;

// Native diagnostics may contain filesystem paths. Only expose the stable code.
function failure(modelCode: ModelErrorCode): HostResult<never> {
	return {
		ok: false,
		error: {
			code: pluginCodes[modelCode],
			message: `Local model: ${modelCode}`,
			data: { modelCode },
		},
	};
}

export function createTrustedJsModels(
	runtime: ModelRuntimePort,
	allowed: boolean,
	lifecycle: AbortSignal,
): TrustedJsModelsV0 {
	async function call<T>(
		operation: () => Promise<ModelResult<T>>,
	): Promise<HostResult<T>> {
		if (lifecycle.aborted) return failure("cancelled");
		if (!allowed)
			return {
				ok: false,
				error: {
					code: "permission-denied",
					message: "models.inference required",
				},
			};
		try {
			const result = await operation();
			if (lifecycle.aborted) return failure("cancelled");
			if (result.ok) return result;
			return failure(
				Object.hasOwn(pluginCodes, result.error.code)
					? result.error.code
					: "inference-failed",
			);
		} catch {
			return failure(lifecycle.aborted ? "cancelled" : "inference-failed");
		}
	}

	// Concurrent opens share one credential. Revocation also covers pending opens.
	let owner: Promise<ModelResult<ModelSessionOwner>> | undefined;
	lifecycle.addEventListener(
		"abort",
		() => {
			void owner
				?.then((result) => {
					if (result.ok) return runtime.releaseOwnerSessions(result.value);
				})
				.catch(() => console.warn("Failed to release plugin model sessions"));
		},
		{ once: true },
	);

	function open<S extends { dispose(): Promise<void> }, T>(
		start: (id: ModelSessionOwner) => Promise<ModelResult<S>>,
		expose: (session: S, guard: typeof call, dispose: () => Promise<void>) => T,
	): Promise<HostResult<T>> {
		return call(async (): Promise<ModelResult<T>> => {
			owner ??= runtime.createOwner().catch(() => ({
				ok: false as const,
				error: {
					code: "inference-failed" as const,
					message: "Owner creation failed",
				},
			}));
			const pending = owner;
			const credential = await pending;
			if (!credential.ok) {
				if (owner === pending) owner = undefined;
				return credential;
			}
			lifecycle.throwIfAborted();
			const result = await start(credential.value);
			if (!result.ok) return result;
			let closed = false;
			const dispose = async () => {
				if (closed || lifecycle.aborted) return;
				closed = true;
				try {
					await result.value.dispose();
				} catch {
					if (!lifecycle.aborted)
						throw new Error("Failed to close model session");
				}
			};
			const guard: typeof call = async (operation) =>
				closed ? failure("session-not-found") : call(operation);
			return { ok: true, value: expose(result.value, guard, dispose) };
		});
	}
	const signal = (caller?: AbortSignal) =>
		caller ? AbortSignal.any([lifecycle, caller]) : lifecycle;
	return {
		getRuntimeInfo: () =>
			call(async () => ({ ok: true, value: await runtime.getRuntimeInfo() })),
		list: (filter) => call(() => runtime.listModels(filter)),
		promptImport: (options) => call(() => runtime.promptImport(options)),
		openTensorSession: (id, options) =>
			open(
				(owner) => runtime.openTensorSession(owner, id, options),
				(s, guard, dispose): TrustedJsTensorSessionV0 => {
					const {
						sessionId,
						modelId,
						inputs,
						outputs,
						hasTokenizer,
						tokenize,
						detokenize,
					} = s;
					return {
						sessionId,
						modelId,
						inputs,
						outputs,
						hasTokenizer,
						dispose,
						run: (inputs, opts) =>
							guard(() => s.run(inputs, { signal: signal(opts?.signal) })),
						readAssetText: (path) => guard(() => s.readAssetText(path)),
						tokenize:
							tokenize && ((text, opts) => guard(() => tokenize(text, opts))),
						detokenize:
							detokenize && ((ids, opts) => guard(() => detokenize(ids, opts))),
					};
				},
			),
		openTextSession: (id, options) =>
			open(
				(owner) => runtime.openTextSession(owner, id, options),
				(s, guard, dispose): TrustedJsTextGenerationSessionV0 => ({
					sessionId: s.sessionId,
					modelId: s.modelId,
					contextLength: s.contextLength,
					dispose,
					countTokens: (text) => guard(() => s.countTokens(text)),
					generate: (request, opts) =>
						guard(() =>
							s.generate(request, { ...opts, signal: signal(opts?.signal) }),
						),
				}),
			),
		openEmbeddingSession: (id, options) =>
			open(
				(owner) => runtime.openEmbeddingSession(owner, id, options),
				(s, guard, dispose): TrustedJsEmbeddingSessionV0 => ({
					sessionId: s.sessionId,
					modelId: s.modelId,
					dimensions: s.dimensions,
					dispose,
					embed: (request, opts) =>
						guard(() => s.embed(request, { signal: signal(opts?.signal) })),
				}),
			),
	};
}
