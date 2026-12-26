import { describe, expect, it, vi } from "vitest";
import { createInferencePort } from "$/application/models/createInferencePort";
import { createCloudJsonProvider } from "$/platform/models/createCloudJsonProvider";
import { createNetworkService } from "$/platform/network/NetworkService";

const request = { mode: { kind: "complete", prompt: "align" } } as const;
const cloud = {
	source: "cloud",
	connectionId: "work",
	modelId: "model",
} as const;
const local = { source: "local", modelId: "model" } as const;

function setup(response: Response) {
	const fetch = vi.fn(async () => response);
	const provider = createCloudJsonProvider(
		createNetworkService({ fetch, isOffline: () => false }),
		{
			url: "https://example.invalid/infer",
			buildBody: (model, input) => ({
				model,
				prompt: input.mode.kind === "complete" ? input.mode.prompt : "",
			}),
		},
	);
	return {
		fetch,
		port: createInferencePort({ cloud: new Map([["work", provider]]) }),
	};
}

describe("JSON inference", () => {
	it("makes a single POST and returns the entire JSON for local processing", async () => {
		const data = { lines: [{ index: 1, text: "hello" }] };
		const { fetch, port } = setup(Response.json(data));
		expect(await port.inferJson(cloud, request)).toEqual({
			ok: true,
			value: data,
		});
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			"https://example.invalid/infer",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ model: "model", prompt: "align" }),
				redirect: "error",
			}),
		);
	});

	it("never uploads on a missing local session, unknown connection or cancellation", async () => {
		const { fetch, port } = setup(Response.json({}));
		expect(await port.inferJson(local, request)).toMatchObject({
			error: { code: "session-not-found" },
		});
		expect(
			await port.inferJson({ ...cloud, connectionId: "unknown" }, request),
		).toMatchObject({ error: { code: "permission-denied" } });
		expect(
			await port.inferJson(cloud, request, { signal: AbortSignal.abort() }),
		).toMatchObject({ error: { code: "cancelled" } });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("rejects invalid JSON and does not expose HTTP error bodies", async () => {
		const malformed = setup(new Response("not json"));
		expect(await malformed.port.inferJson(cloud, request)).toMatchObject({
			error: { code: "invalid-response" },
		});
		const limited = setup(new Response("sensitive details", { status: 429 }));
		const result = await limited.port.inferJson(cloud, request);
		expect(result).toMatchObject({ error: { code: "rate-limited" } });
		expect(JSON.stringify(result)).not.toContain("sensitive details");
		expect(limited.fetch).toHaveBeenCalledTimes(1);
	});

	it("keeps ownership local and rejects truncated generations even if parseable", async () => {
		const value = {
			text: '{"lines":[]}',
			usage: { promptTokens: 1, completionTokens: 2 },
		};
		const generate = vi
			.fn()
			.mockResolvedValueOnce({
				ok: true,
				value: { ...value, finishReason: "stop" },
			})
			.mockResolvedValueOnce({
				ok: true,
				value: { ...value, finishReason: "length" },
			});
		const port = createInferencePort({
			local: new Map([["model", { generate }]]),
		});
		expect(await port.inferJson(local, request)).toEqual({
			ok: true,
			value: { lines: [] },
		});
		expect(generate).toHaveBeenCalledWith(
			{ ...request, responseFormat: { type: "json_object" } },
			undefined,
		);
		expect(await port.inferJson(local, request)).toMatchObject({
			error: { code: "invalid-response" },
		});
	});
});
