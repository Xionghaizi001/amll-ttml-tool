import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	encodeTensorPacket,
	type ModelSessionOwner,
	type TextGenerateChunk,
} from "$/kernel/platform/models";

const { invoke, isTauri } = vi.hoisted(() => ({
	invoke: vi.fn(),
	isTauri: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({
	invoke,
	isTauri,
	Channel: class {
		constructor(public onmessage?: (chunk: TextGenerateChunk) => void) {}
	},
}));

const owner = "owner" as ModelSessionOwner;
const opened = { sessionId: "session", modelId: "model" };
const request = { mode: { kind: "complete", prompt: "hello" } } as const;

beforeEach(() => {
	vi.resetModules();
	isTauri.mockReturnValue(true);
	invoke.mockReset().mockResolvedValue(true);
});

describe("model runtime", () => {
	it("reports unsupported web operations without IPC", async () => {
		isTauri.mockReturnValue(false);
		const { modelRuntime } = await import("$/platform/models");
		expect((await modelRuntime.getRuntimeInfo()).available).toBe(false);
		expect(await modelRuntime.listModels()).toMatchObject({
			ok: false,
			error: { code: "unsupported-platform" },
		});
		expect(invoke).not.toHaveBeenCalled();
	});

	it("streams chunks and cancels only the active request for this owner", async () => {
		const { modelRuntime } = await import("$/platform/models");
		invoke.mockResolvedValueOnce({ ...opened, contextLength: 512 });
		const session = await modelRuntime.openTextSession(owner, opened.modelId);
		if (!session.ok) throw session.error;
		const controller = new AbortController();
		const onChunk = vi.fn();
		const chunk = { delta: "hi", tokenCount: 1 };
		invoke.mockImplementationOnce(async (_, { onChunk: channel }) => {
			channel.onmessage(chunk);
			controller.abort();
			channel.onmessage(chunk);
			throw { code: "cancelled", message: "cancelled" };
		});
		const result = await session.value.generate(request, {
			onChunk,
			signal: controller.signal,
			timeoutMs: 500,
		});
		expect(onChunk).toHaveBeenCalledExactlyOnceWith(chunk);
		expect(result).toMatchObject({ ok: false, error: { code: "cancelled" } });
		expect(invoke.mock.calls[1]).toMatchObject([
			"models_generate_text",
			{
				owner,
				sessionId: opened.sessionId,
				request,
				timeoutMs: 500,
				requestId: expect.any(String),
			},
		]);
		expect(invoke).toHaveBeenLastCalledWith("models_cancel_request", {
			owner,
			requestId: invoke.mock.calls[1][1].requestId,
		});
	});

	it("splits dynamic-width embedding batches and rejects mismatched row counts", async () => {
		const { modelRuntime } = await import("$/platform/models");
		invoke.mockResolvedValueOnce({ ...opened, dimensions: 0 });
		const session = await modelRuntime.openEmbeddingSession(
			owner,
			opened.modelId,
		);
		if (!session.ok) throw session.error;
		const packet = encodeTensorPacket([
			{
				name: "embeddings",
				dtype: "f32",
				dims: [2, 2],
				data: new Float32Array([1, 2, 3, 4]),
			},
		]);
		invoke.mockResolvedValue(packet.buffer);
		expect(await session.value.embed({ texts: ["a", "b"] })).toEqual({
			ok: true,
			value: {
				dimensions: 2,
				vectors: [new Float32Array([1, 2]), new Float32Array([3, 4])],
			},
		});
		expect(await session.value.embed({ texts: ["a"] })).toMatchObject({
			ok: false,
			error: { code: "inference-failed" },
		});
	});

	it("uses binary tensor IPC and ignores aborts after completion or before dispatch", async () => {
		const { modelRuntime } = await import("$/platform/models");
		invoke.mockResolvedValueOnce({
			...opened,
			inputs: [],
			outputs: [],
			hasTokenizer: false,
		});
		const session = await modelRuntime.openTensorSession(owner, opened.modelId);
		if (!session.ok) throw session.error;
		const tensors = [
			{ name: "x", data: new Float32Array([2]), dtype: "f32", dims: [1] },
		] as const;
		const packet = encodeTensorPacket(tensors);
		invoke.mockResolvedValueOnce(packet.buffer);
		const controller = new AbortController();
		const options = { signal: controller.signal };
		expect(await session.value.run(tensors, options)).toEqual({
			ok: true,
			value: tensors,
		});
		controller.abort();
		expect(await session.value.run(tensors, options)).toMatchObject({
			error: { code: "cancelled" },
		});
		expect(invoke).toHaveBeenCalledTimes(2);
		expect(invoke.mock.calls[1]).toMatchObject([
			"models_run_tensor",
			packet,
			{
				headers: {
					"x-amll-owner": owner,
					"x-amll-session-id": opened.sessionId,
					"x-amll-request-id": expect.any(String),
				},
			},
		]);
	});
});
