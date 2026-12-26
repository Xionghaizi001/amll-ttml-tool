import type {
	CloudJsonProvider,
	HostTextGenerationSession,
	InferencePort,
} from "$/kernel/platform/models";

/** The host retains ownership of local sessions and grants connections explicitly. */
export function createInferencePort(providers: {
	readonly local?: ReadonlyMap<
		string,
		Pick<HostTextGenerationSession, "generate">
	>;
	readonly cloud?: ReadonlyMap<string, CloudJsonProvider>;
}): InferencePort {
	return {
		async inferJson(target, request, options) {
			if (options?.signal?.aborted)
				return {
					ok: false,
					error: { code: "cancelled", message: "Inference cancelled" },
				};
			if (!target.modelId.trim())
				return {
					ok: false,
					error: { code: "invalid-input", message: "Missing model ID" },
				};

			// A missing or failed local model must never result in an upload.
			if (target.source === "cloud") {
				const send = providers.cloud?.get(target.connectionId);
				if (!send)
					return {
						ok: false,
						error: {
							code: "permission-denied",
							message: "Cloud connection unavailable",
						},
					};
				return send(target.modelId, request, options);
			}

			const session = providers.local?.get(target.modelId);
			if (!session)
				return {
					ok: false,
					error: {
						code: "session-not-found",
						message: "Local model session unavailable",
					},
				};
			const result = await session.generate(
				{
					...request,
					responseFormat: request.responseFormat ?? { type: "json_object" },
				},
				options,
			);
			if (!result.ok) return result;
			if (result.value.finishReason === "cancelled")
				return {
					ok: false,
					error: { code: "cancelled", message: "Inference cancelled" },
				};
			if (result.value.finishReason === "length")
				return {
					ok: false,
					error: {
						code: "invalid-response",
						message: "Model output truncated",
					},
				};
			try {
				return { ok: true, value: JSON.parse(result.value.text) };
			} catch {
				return {
					ok: false,
					error: { code: "invalid-response", message: "Invalid model JSON" },
				};
			}
		},
	};
}
