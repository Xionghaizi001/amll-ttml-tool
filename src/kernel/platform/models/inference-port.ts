import type { JsonValue } from "@amll-ttml-tool/plugin-api";
import type { ModelErrorCode } from "./errors";
import type { TextGenerateRequest, TextResponseFormat } from "./inference";

/** A connection is a host-managed configuration, never a URL or API key. */
export type InferenceTarget =
	| { readonly source: "local"; readonly modelId: string }
	| {
			readonly source: "cloud";
			readonly connectionId: string;
			readonly modelId: string;
	  };

export type JsonInferenceRequest = Omit<
	TextGenerateRequest,
	"responseFormat"
> & {
	readonly responseFormat?: Exclude<TextResponseFormat, { type: "text" }>;
};

export interface InferenceOptions {
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
}

export type JsonInferenceResult =
	| { readonly ok: true; readonly value: JsonValue }
	| {
			readonly ok: false;
			readonly error: {
				readonly code:
					| ModelErrorCode
					| "invalid-response"
					| "authentication-failed"
					| "rate-limited"
					| "network"
					| "service-unavailable";
				readonly message: string;
			};
	  };

/** The caller validates the returned JSON against its task before editing locally. */
export interface InferencePort {
	inferJson(
		target: InferenceTarget,
		request: JsonInferenceRequest,
		options?: InferenceOptions,
	): Promise<JsonInferenceResult>;
}

export type CloudJsonProvider = (
	modelId: string,
	request: JsonInferenceRequest,
	options?: InferenceOptions,
) => Promise<JsonInferenceResult>;
