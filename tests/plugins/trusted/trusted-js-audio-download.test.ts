import { MockTrustedJsHost } from "@amll-ttml-tool/plugin-sdk-js/testing";
import { describe, expect, it, vi } from "vitest";
import { createPluginNetworkPort } from "$/plugins/adapters/plugin-network";
import { createRealTrustedHost } from "./real-host-fixture";

const bytes = new Uint8Array([1, 2, 3, 4]).buffer;

describe("audio.load", () => {
	it("hands the host a File and maps failures", async () => {
		const loadAudio = vi.fn(async (_file: File) => undefined);
		const { host, handle } = createRealTrustedHost({
			pluginId: "audio-test",
			ports: { loadAudio },
		});
		expect(
			await host.audio.load({
				name: "a.flac",
				type: "audio/flac",
				data: bytes,
			}),
		).toEqual({ ok: true, value: null });
		const file = loadAudio.mock.calls[0][0];
		expect([file.name, file.type, file.size]).toEqual([
			"a.flac",
			"audio/flac",
			4,
		]);

		for (const bad of [
			{ name: "a.txt", data: bytes },
			{ name: "a.mp3", data: new ArrayBuffer(0) },
			{ name: "a.mp3", data: "x" as unknown as ArrayBuffer },
		])
			expect(await host.audio.load(bad)).toMatchObject({
				ok: false,
				error: { code: "invalid-params" },
			});
		expect(loadAudio).toHaveBeenCalledOnce();

		loadAudio.mockRejectedValueOnce(new Error("decode failed"));
		expect(await host.audio.load({ name: "b.mp3", data: bytes })).toMatchObject(
			{
				ok: false,
				error: { code: "internal", message: "decode failed" },
			},
		);
		handle.dispose();
		expect(await host.audio.load({ name: "c.mp3", data: bytes })).toMatchObject(
			{
				ok: false,
				error: { code: "cancelled" },
			},
		);
	});
});

describe("network.download", () => {
	it("returns bytes with progress and refuses non-GET", async () => {
		const port = createPluginNetworkPort({
			isOffline: () => false,
			fetch: async () =>
				new Response(new Uint8Array([9, 8, 7]), {
					headers: { "content-length": "3", "content-type": "audio/mpeg" },
				}),
		});
		const onProgress = vi.fn();
		const result = await port.download(
			{ url: "https://example.com/a.mp3" },
			{ pluginId: "p", onProgress },
		);
		if (!result.ok) throw new Error(result.error.message);
		expect([...new Uint8Array(result.value.body)]).toEqual([9, 8, 7]);
		expect(result.value.headers["content-type"]).toBe("audio/mpeg");
		expect(onProgress).toHaveBeenLastCalledWith(3, 3);
		expect(
			await port.download(
				{ url: "https://example.com", method: "POST" },
				{ pluginId: "p" },
			),
		).toMatchObject({ ok: false, error: { code: "invalid-params" } });
	});

	it("is mirrored by the mock host", async () => {
		const mock = new MockTrustedJsHost({
			pluginId: "p",
			onDownload: () => ({
				ok: true,
				status: 200,
				statusText: "OK",
				headers: {},
				body: bytes,
			}),
		});
		const result = await mock.network.download({ url: "https://example.com" });
		expect(result.ok && result.value.body.byteLength).toBe(4);
		expect(await mock.audio.load({ name: "a.mp3", data: bytes })).toEqual({
			ok: true,
			value: null,
		});
		expect(mock.audio.getState().loaded).toBe(true);
		expect(mock.loadedAudio).toEqual([
			{ name: "a.mp3", type: undefined, byteLength: 4 },
		]);
	});
});
