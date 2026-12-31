import type { ModelResult, ModelRuntimePort } from "$/kernel/platform/models";

async function unsupported(): Promise<ModelResult<never>> {
	return {
		ok: false,
		error: {
			code: "unsupported-platform",
			message: "Local models require the desktop app.",
		},
	};
}

export const unsupportedModelRuntime: ModelRuntimePort = {
	createOwner: unsupported,
	async getRuntimeInfo() {
		return {
			available: false,
			supportedFormats: [],
			supportedCapabilities: [],
			providers: [],
			defaultProvider: "auto",
		};
	},
	listModels: unsupported,
	getResidentCounts: unsupported,
	unloadModel: unsupported,
	getModel: unsupported,
	promptImport: unsupported,
	updateModelMeta: unsupported,
	relinkModel: unsupported,
	removeModel: unsupported,
	readModelAssetText: unsupported,
	openTensorSession: unsupported,
	openTextSession: unsupported,
	openEmbeddingSession: unsupported,
	async releaseOwnerSessions() {},
};
