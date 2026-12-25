export type ModelErrorCode =
	| "unsupported-platform"
	| "permission-denied"
	| "model-not-found"
	| "session-not-found"
	| "file-missing"
	| "invalid-model"
	| "capability-mismatch"
	| "invalid-input"
	| "context-overflow"
	| "payload-too-large"
	| "resource-limit"
	| "timeout"
	| "cancelled"
	| "inference-failed";

export interface ModelErrorInfo {
	readonly code: ModelErrorCode;
	readonly message: string;
}

export class ModelRuntimeError extends Error {
	constructor(
		public readonly code: ModelErrorCode,
		message: string,
	) {
		super(message);
		this.name = "ModelRuntimeError";
	}
}

export type ModelResult<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: ModelErrorInfo };
