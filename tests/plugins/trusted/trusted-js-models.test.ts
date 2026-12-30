import { describe, expect, it, vi } from "vitest";
import type {
	HostTextGenerationSession,
	ModelResult,
	ModelRuntimePort,
	ModelSessionOwner,
} from "$/kernel/platform/models";
import { unsupportedModelRuntime } from "$/platform/models/UnsupportedModelRuntime";
import { createRealTrustedHost } from "./real-host-fixture";

const owner = "private-credential" as ModelSessionOwner;
const success = <T>(value: T) => ({ ok: true as const, value });
function fixture(overrides: Partial<ModelRuntimePort> = {}) {
	const abort = new AbortController();
	const createOwner = vi.fn(async () => success(owner));
	const releaseOwnerSessions = vi.fn(async () => {});
	const models = {
		...unsupportedModelRuntime,
		createOwner,
		releaseOwnerSessions,
		...overrides,
	};
	const { host, handle } = createRealTrustedHost({
		pluginId: "model-test",
		capabilities: ["models.inference"],
		signal: abort.signal,
		ports: { models },
	});
	return {
		models: host.models,
		handle,
		abort,
		createOwner,
		releaseOwnerSessions,
	};
}

describe("trusted-js model sessions", () => {
	it("shares one private owner across ports, combines cancellation and revokes on unload", async () => {
		const dispose = vi.fn(async () => {});
		const generate = vi
			.fn<HostTextGenerationSession["generate"]>()
			.mockResolvedValue({
				ok: false,
				error: { code: "context-overflow", message: "C:/private/model.gguf" },
			});
		const openTensorSession = vi
			.fn<ModelRuntimePort["openTensorSession"]>()
			.mockResolvedValue(
				success({
					sessionId: "tensor",
					modelId: "a",
					inputs: [],
					outputs: [],
					hasTokenizer: false,
					dispose,
					readAssetText: async () => success("asset"),
					run: async () => success([]),
				}),
			);
		const openEmbeddingSession = vi
			.fn<ModelRuntimePort["openEmbeddingSession"]>()
			.mockResolvedValue(
				success({
					sessionId: "embedding",
					modelId: "c",
					dimensions: 1,
					dispose,
					embed: async () =>
						success({ dimensions: 1, vectors: [new Float32Array([1])] }),
				}),
			);
		const openTextSession = vi
			.fn<ModelRuntimePort["openTextSession"]>()
			.mockResolvedValue(
				success({
					sessionId: "text",
					modelId: "b",
					contextLength: 128,
					dispose,
					countTokens: async () => success(1),
					generate,
					owner,
				}),
			);
		const { models, abort, handle, createOwner, releaseOwnerSessions } =
			fixture({ openTensorSession, openTextSession, openEmbeddingSession });
		const [tensor, text, embedding] = await Promise.all([
			models.openTensorSession("a"),
			models.openTextSession("b", { contextLength: 128 }),
			models.openEmbeddingSession("c"),
		]);
		expect(createOwner).toHaveBeenCalledOnce();
		expect(openTensorSession).toHaveBeenCalledWith(owner, "a", undefined);
		expect(openTextSession).toHaveBeenCalledWith(owner, "b", {
			contextLength: 128,
		});
		expect(openEmbeddingSession).toHaveBeenCalledWith(owner, "c", undefined);
		if (!text.ok || !tensor.ok || !embedding.ok)
			throw Error("Expected model sessions");
		expect(text.value).not.toHaveProperty("owner");
		const caller = new AbortController();
		const request = { mode: { kind: "complete" as const, prompt: "hello" } };
		const failure = await text.value.generate(request, {
			signal: caller.signal,
		});
		expect(failure).toMatchObject({
			ok: false,
			error: {
				code: "payload-too-large",
				data: { modelCode: "context-overflow" },
			},
		});
		expect(JSON.stringify(failure)).not.toContain("private");
		caller.abort();
		expect(generate.mock.calls[0][1]?.signal?.aborted).toBe(true);
		await text.value.generate(request);
		expect(generate.mock.calls[1][1]?.signal?.aborted).toBe(false);
		await tensor.value.dispose();
		await tensor.value.dispose();
		expect(dispose).toHaveBeenCalledOnce();
		await expect(
			tensor.value.readAssetText("config.json"),
		).resolves.toMatchObject({ ok: false, error: { code: "not-found" } });
		abort.abort();
		handle.dispose();
		expect(generate.mock.calls[1][1]?.signal?.aborted).toBe(true);
		await expect(
			embedding.value.embed({ texts: ["a"] }),
		).resolves.toMatchObject({ ok: false, error: { code: "cancelled" } });
		expect(releaseOwnerSessions).toHaveBeenCalledExactlyOnceWith(owner);
	});
	it("revokes a late credential without opening a session", async () => {
		const pending = Promise.withResolvers<ModelResult<ModelSessionOwner>>();
		const openTextSession = vi.fn<ModelRuntimePort["openTextSession"]>();
		const { models, handle, releaseOwnerSessions } = fixture({
			createOwner: () => pending.promise,
			openTextSession,
		});
		const opening = models.openTextSession("a");
		handle.dispose();
		pending.resolve(success(owner));
		await expect(opening).resolves.toMatchObject({
			ok: false,
			error: { code: "cancelled" },
		});
		expect(openTextSession).not.toHaveBeenCalled();
		expect(releaseOwnerSessions).toHaveBeenCalledExactlyOnceWith(owner);
	});
	it("revokes pending opens before the runtime responds", async () => {
		const pending =
			Promise.withResolvers<ModelResult<HostTextGenerationSession>>();
		const started = Promise.withResolvers<void>();
		const { models, abort, releaseOwnerSessions } = fixture({
			openTextSession: () => {
				started.resolve();
				return pending.promise;
			},
		});
		const opening = models.openTextSession("b");
		await started.promise;
		abort.abort();
		await Promise.resolve();
		expect(releaseOwnerSessions).toHaveBeenCalledExactlyOnceWith(owner);
		pending.resolve({
			ok: false,
			error: { code: "permission-denied", message: "revoked" },
		});
		await expect(opening).resolves.toMatchObject({
			ok: false,
			error: { code: "cancelled" },
		});
	});
});
