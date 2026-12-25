import type { JsonValue } from "@amll-ttml-tool/plugin-api";
import type { TensorDType } from "./metadata";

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
