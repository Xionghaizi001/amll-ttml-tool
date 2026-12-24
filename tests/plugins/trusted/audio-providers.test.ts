import type { TrustedJsAudioProviderV0 } from "@amll-ttml-tool/plugin-sdk-js";
import { expect, it, vi } from "vitest";
import { toast } from "$/plugins/adapters/notifications";
import { audioProviderPreferencesAtom } from "$/plugins/trusted/audio-providers";
import { fetchAudio, finishAudioAcquisition, toAudioFile } from "$/plugins/trusted/audio-acquisition";
import { defaultAudioRouteAtom, planAudioRoute } from "$/plugins/trusted/audio-processors";
import { globalStore } from "$/states/store";
import { createRealTrustedHost } from "./real-host-fixture";

const source = { kind: "platform-track", platformId: "com.example.music", trackId: "01" } as const;
const provider = (providerId: string, priority = 0): TrustedJsAudioProviderV0 => ({
	providerId,
	name: providerId,
	priority,
	supports: { platformIds: [source.platformId], quality: ["Hi-Res"] },
	fetch: async () => ({
		ok: true,
		providerId,
		source,
		file: { name: "audio.mp3", data: new ArrayBuffer(1) },
	}),
});

it("routes canonical platform tracks and HTTPS links only to declared providers", async () => {
	const { host: { audio }, handle } = createRealTrustedHost({ pluginId: "sources" });
	try {
		const tracks = vi.fn(provider("tracks").fetch);
		const links = vi.fn(provider("links").fetch);
		audio.registerProvider({ ...provider("tracks"), fetch: tracks });
		audio.registerProvider({
			...provider("links"), fetch: links,
			supports: { links: [{ host: "music.example", pathPrefix: "/song/" }], quality: ["Hi-Res"] },
		});
		const track = { ...source, trackId: "00Ab" };
		await expect(audio.acquire!({
			source: { ...track, platformId: " COM.Example.Music " },
		})).resolves.toMatchObject({ ok: true, source: track, providerId: "tracks" });
		expect(tracks.mock.calls[0][0].source).toEqual(track);
		const link = { kind: "link", url: "https://music.example/song/01?q=A" } as const;
		await expect(audio.acquire!({
			source: { ...link, url: "https://MUSIC.example:443/song/01?q=A" },
		})).resolves.toMatchObject({ ok: true, source: link, providerId: "links" });
		expect(links.mock.calls[0][0].source).toEqual(link);
		for (const invalid of [
			{ ...source, trackId: " " },
			{ ...link, url: "http://music.example/song/01" },
			{ ...link, url: "https://music.example/album/01" },
			{ ...link, url: "https://other.example/song/01" },
			{ ...link, url: "/song/01" },
		]) {
			await expect(audio.fetch({ source: invalid })).resolves.toMatchObject({
				ok: false, error: { category: "unsupported-source" },
			});
		}
		expect(tracks).toHaveBeenCalledOnce();
		expect(links).toHaveBeenCalledOnce();
	} finally {
		handle.dispose();
	}
});

it("uses the default route only for explicit processing and isolates per-request overrides", async () => {
	const { host: { audio }, handle } = createRealTrustedHost({ pluginId: "routes" });
	const previous = globalStore.get(defaultAudioRouteAtom);
	const steps = ["fetch", "process", "load"] as const;
	try {
		audio.registerProvider(provider("a"));
		const load = vi.spyOn(audio, "load").mockResolvedValue({ ok: true, value: null });
		for (const id of ["one", "two"]) {
			audio.registerProcessor({
				processorId: id, name: id,
				supports: { inputExtensions: ["mp3"], outputExtensions: ["mp3"] },
				async process(input) {
					if (input.kind !== "file") throw new Error("expected file");
					return { ok: true, file: { ...input.file, name: id + "-" + input.file.name } };
				},
			});
		}
		globalStore.set(defaultAudioRouteAtom, ["one", "two"]);
		await expect(audio.acquire!({ source, steps, route: ["two"] })).resolves.toMatchObject({
			ok: true, file: { name: "two-audio.mp3" },
		});
		await expect(audio.acquire!({ source, steps })).resolves.toMatchObject({
			ok: true, completedSteps: ["fetch", { processorId: "one" }, { processorId: "two" }, "load"],
		});
		expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ name: "two-one-audio.mp3" }));
		await expect(audio.acquire!({ source, steps, route: [] })).resolves.toMatchObject({
			ok: true, completedSteps: ["fetch", "load"],
		});
		await expect(audio.acquire!({ source })).resolves.toMatchObject({ completedSteps: ["fetch"] });
		await expect(audio.acquire!({ source, steps, route: ["missing"] })).resolves.toMatchObject({
			ok: false, failedStep: "process", processorId: "missing",
		});
		expect(load).toHaveBeenCalledTimes(3);
	} finally {
		globalStore.set(defaultAudioRouteAtom, previous);
		handle.dispose();
	}
});

it("resumes a confirmed fetch with the same source, repeated steps and session output as acquire", async () => {
	const loadAudio = vi.fn(async (_file: File) => {});
	const { host: { audio }, handle } = createRealTrustedHost({
		pluginId: "confirmation", ports: { loadAudio },
	});
	try {
		const fetch = vi.fn(provider("music").fetch);
		audio.registerProvider({ ...provider("music"), fetch });
		const inputs: string[] = [];
		audio.registerProcessor({
			processorId: "edit", name: "Edit",
			supports: { inputExtensions: ["mp3"], outputExtensions: ["mp3"] },
			async process(input) {
				if (input.kind !== "file") throw new Error("expected file");
				expect(input).toMatchObject({ source, providerId: "music" });
				inputs.push(input.file.name);
				return { ok: true, file: { ...input.file, name: "edited-" + input.file.name } };
			},
		});
		const route = ["edit", "edit"];
		const pending = await fetchAudio({ source, providerId: "music" });
		if (!pending.ok) throw new Error(pending.error.message);
		expect(loadAudio).not.toHaveBeenCalled();
		const confirm = (signal: AbortSignal) => finishAudioAcquisition(
			pending, planAudioRoute(route), signal, async (file) => {
				await loadAudio(toAudioFile(file));
				return { ok: true, value: null };
			},
		);
		await expect(confirm(AbortSignal.abort())).resolves.toMatchObject({
			ok: false, failedStep: "process", error: { category: "cancelled" },
		});
		expect(inputs).toEqual([]);
		const confirmed = await confirm(new AbortController().signal);
		expect(fetch).toHaveBeenCalledOnce();
		expect(inputs).toEqual(["audio.mp3", "edited-audio.mp3"]);
		expect(confirmed).toMatchObject({
			ok: true, completedSteps: ["fetch", { processorId: "edit" }, { processorId: "edit" }, "load"],
		});
		await expect(audio.acquire!({ source, steps: ["fetch", "process", "load"], route }))
			.resolves.toEqual(confirmed);
		expect(loadAudio.mock.calls.map(([file]) => file.name)).toEqual([
			"edited-edited-audio.mp3", "edited-edited-audio.mp3",
		]);
	} finally {
		handle.dispose();
	}
});

it("stops at the first processor failure without exposing intermediate files", async () => {
	const { host: { audio }, handle } = createRealTrustedHost({ pluginId: "route-failure" });
	try {
		audio.registerProvider(provider("a"));
		const load = vi.spyOn(audio, "load");
		const file = { name: "intermediate.mp3", data: new ArrayBuffer(2) };
		const error = { category: "processor-error", message: "failed", retryable: true } as const;
		const supports = { inputExtensions: ["mp3"], outputExtensions: ["mp3"] } as const;
		const first = vi.fn(async () => ({ ok: true as const, file, metadata: { private: true } }));
		audio.registerProcessor({ processorId: "first", name: "First", supports, process: first });
		audio.registerProcessor({
			processorId: "fail", name: "Fail", supports,
			async process(input) {
				expect(input).toMatchObject({ file, source, providerId: "a" });
				expect(input).not.toHaveProperty("metadata");
				return { ok: false, error: { ...error, file }, file };
			},
		});
		await expect(audio.acquire!({
			source, steps: ["fetch", "process", "load"], route: ["first", "fail", "first"],
		})).resolves.toEqual({
			ok: false, failedStep: "process", processorId: "fail", error,
			completedSteps: ["fetch", { processorId: "first" }],
		});
		expect(first).toHaveBeenCalledOnce();
		expect(load).not.toHaveBeenCalled();
	} finally {
		handle.dispose();
	}
});

it("cancels processing on registration disposal before loading", async () => {
	const { host: { audio }, handle } = createRealTrustedHost({ pluginId: "cancel-route" });
	try {
		audio.registerProvider(provider("a"));
		const load = vi.spyOn(audio, "load");
		const registration = audio.registerProcessor({
			processorId: "stop", name: "Stop",
			supports: { inputExtensions: ["mp3"], outputExtensions: ["mp3"] },
			process() {
				registration.dispose();
				return new Promise(() => {});
			},
		});
		await expect(audio.acquire!({ source, steps: ["fetch", "process", "load"], route: ["stop"] }))
			.resolves.toMatchObject({ failedStep: "process", error: { category: "cancelled" } });
		expect(load).not.toHaveBeenCalled();
	} finally {
		handle.dispose();
	}
});

it("acquires validated audio and loads only on explicit request", async () => {
	const { host: { audio }, handle } = createRealTrustedHost({ pluginId: "acquire" });
	try {
		const steps = ["fetch", "load"] as const;
		const load = vi.spyOn(audio, "load").mockResolvedValue({ ok: true, value: null });
		const fetch = vi.fn(provider("a").fetch);
		audio.registerProvider({ ...provider("a"), fetch });
		await expect(audio.acquire!({ source })).resolves.toMatchObject({
			ok: true, source, providerId: "a", completedSteps: ["fetch"],
		});
		fetch.mockResolvedValueOnce({
			ok: true, source, providerId: "a", file: { name: "empty.mp3", data: new ArrayBuffer(0) },
		});
		await expect(audio.acquire!({ source, steps })).resolves.toMatchObject({
			ok: false, failedStep: "fetch", completedSteps: [], error: { category: "invalid-audio" },
		});
		expect(load).not.toHaveBeenCalled();
		await expect(audio.acquire!({ source, steps })).resolves.toMatchObject({
			ok: true, completedSteps: steps,
		});
		expect(load).toHaveBeenCalledOnce();
	} finally {
		handle.dispose();
	}
});

it("applies host preferences across plugins and never overrides disabled providers", async () => {
	const owner = createRealTrustedHost({ pluginId: "owner" });
	const caller = createRealTrustedHost({ pluginId: "caller" });
	const prefs = globalStore.get(audioProviderPreferencesAtom);
	const audio = caller.host.audio;
	try {
		for (const item of [provider("c", 1), provider("b"), provider("a")])
			owner.host.audio.registerProvider(item);
		await expect(audio.fetch({ source })).resolves.toMatchObject({ providerId: "c" });
		globalStore.set(audioProviderPreferencesAtom, { disabled: ["c"], order: [] });
		await expect(audio.fetch({ source })).resolves.toMatchObject({ providerId: "a" });
		globalStore.set(audioProviderPreferencesAtom, { disabled: ["c"], order: ["b"] });
		await expect(audio.fetch({ source })).resolves.toMatchObject({ providerId: "b" });
		globalStore.set(audioProviderPreferencesAtom, { disabled: ["c"], order: ["b"], preferred: "a" });
		await expect(audio.fetch({ source })).resolves.toMatchObject({ providerId: "a" });
		await expect(audio.fetch({ source, providerId: "b" })).resolves.toMatchObject({ providerId: "b" });
		await expect(audio.fetch({ source, providerId: "c" })).resolves.toMatchObject({ ok: false });
	} finally {
		owner.handle.dispose();
		caller.handle.dispose();
		globalStore.set(audioProviderPreferencesAtom, prefs);
	}
});

it("resolves quality and declared options independently for each attempt", async () => {
	const { host, handle } = createRealTrustedHost({ pluginId: "settings" });
	const prefs = globalStore.get(audioProviderPreferencesAtom);
	try {
		globalStore.set(audioProviderPreferencesAtom, {
			disabled: [], order: [], quality: "无损",
			providerOptions: { a: { cache: true }, b: { cache: false, tags: true } },
		});
		const cache = { id: "cache", label: "Cache", type: "boolean", defaultValue: false } as const;
		const first = vi.fn<TrustedJsAudioProviderV0["fetch"]>().mockResolvedValue({
			ok: false, error: { category: "network", message: "offline", retryable: true },
		});
		const second = vi.fn(provider("b").fetch);
		host.audio.registerProvider({ ...provider("a"), options: [cache], fetch: first });
		host.audio.registerProvider({
			...provider("b"), fetch: second,
			supports: { platformIds: [source.platformId], quality: ["无损", "Hi-Res"] },
			options: [cache, { ...cache, id: "tags" }, { ...cache, id: "extra" }],
		});
		await host.audio.fetch({ source, quality: "Hi-Res", options: { tags: false } });
		expect(first.mock.calls[0][0].options).toEqual({ cache: true });
		expect(second.mock.calls[0][0].quality).toBe("Hi-Res");
		expect(second.mock.calls[0][0].options).toEqual({ cache: false, tags: false, extra: false });
		await host.audio.fetch({ source });
		expect(second.mock.calls[1][0]).toMatchObject({ quality: "无损", options: { tags: true } });
		await expect(host.audio.fetch({ source, providerId: "a" })).resolves.toMatchObject({
			ok: false, error: { category: "unavailable", retryable: false },
		});
		expect(first).toHaveBeenCalledOnce();
		expect(second).toHaveBeenCalledTimes(2);
	} finally {
		handle.dispose();
		globalStore.set(audioProviderPreferencesAtom, prefs);
	}
});

it("cancels acquisition even if the provider ignores the signal", async () => {
	const { host: { audio }, handle } = createRealTrustedHost({ pluginId: "cancel" });
	try {
		const controller = new AbortController();
		const hanging = vi.fn<TrustedJsAudioProviderV0["fetch"]>(() => new Promise(() => {}));
		const fallback = vi.fn(provider("b").fetch);
		audio.registerProvider({ ...provider("a"), fetch: hanging });
		audio.registerProvider({ ...provider("b"), fetch: fallback });
		const load = vi.spyOn(audio, "load");
		const pending = audio.acquire!({ source, signal: controller.signal, steps: ["fetch", "load"] });
		controller.abort();
		expect(hanging.mock.calls[0][0].signal.aborted).toBe(true);
		await expect(pending).resolves.toMatchObject({
			failedStep: "fetch", error: { category: "cancelled", retryable: false },
		});
		expect(fallback).not.toHaveBeenCalled();
		expect(load).not.toHaveBeenCalled();
	} finally {
		handle.dispose();
	}
});

it("respects explicit selection and stops fallback at the first terminal failure", async () => {
	const { host: { audio }, handle } = createRealTrustedHost({ pluginId: "fallback" });
	try {
		const first = vi.fn<TrustedJsAudioProviderV0["fetch"]>().mockResolvedValue({
			ok: false, error: { category: "network", retryable: true, message: "offline" },
		});
		const second = vi.fn<TrustedJsAudioProviderV0["fetch"]>().mockResolvedValue({
			ok: false, error: { category: "not-found", retryable: true, message: "missing" },
		});
		const third = vi.fn(provider("c").fetch);
		audio.registerProvider({ ...provider("a"), fetch: first });
		audio.registerProvider({ ...provider("b"), fetch: second });
		audio.registerProvider({ ...provider("c"), fetch: third });
		await expect(audio.acquire!({ source, providerId: "a" })).resolves.toMatchObject({
			error: { category: "network", providerId: "a" },
		});
		expect(second).not.toHaveBeenCalled();
		await expect(audio.acquire!({ source })).resolves.toMatchObject({
			error: { category: "not-found", providerId: "b" },
		});
		expect(second).toHaveBeenCalledOnce();
		first.mockRejectedValueOnce(new Error("https://example.org/?token=secret"));
		const thrown = await audio.fetch({ source });
		expect(thrown).toMatchObject({ error: { category: "provider-error", retryable: false } });
		expect(JSON.stringify(thrown)).not.toContain("secret");
		expect(third).not.toHaveBeenCalled();
	} finally {
		handle.dispose();
	}
});

it("skips replaced fallback registrations and cancels active work on unload", async () => {
	const owner = createRealTrustedHost({ pluginId: "owner" });
	const caller = createRealTrustedHost({ pluginId: "caller" });
	const audio = caller.host.audio;
	try {
		const old = owner.host.audio.registerProvider(provider("b"));
		const first = audio.registerProvider({
			...provider("a"),
			fetch: async () => ({
				ok: false,
				error: { category: "network", retryable: true, message: "offline" },
			}),
		});
		const pending = audio.fetch({ source });
		old.dispose();
		const fetch = vi.fn(provider("b").fetch);
		owner.host.audio.registerProvider({ ...provider("b"), fetch });
		await expect(pending).resolves.toMatchObject({ error: { category: "network" } });
		expect(fetch).not.toHaveBeenCalled();
		first.dispose();
		const active = audio.fetch({ source });
		owner.handle.dispose();
		expect(fetch.mock.calls[0][0].signal.aborted).toBe(true);
		await expect(active).resolves.toMatchObject({ error: { category: "cancelled" } });
		await expect(audio.fetch({ source })).resolves.toMatchObject({ error: { category: "unsupported-source" } });
	} finally {
		owner.handle.dispose();
		caller.handle.dispose();
	}
});

it("falls back to progressively lower qualities when requested quality is unavailable and notifies the user", async () => {
	const { host: { audio }, handle } = createRealTrustedHost({ pluginId: "quality-fallback" });
	const warnSpy = vi.spyOn(toast, "warn").mockImplementation(() => {});
	try {
		const attempted: (string | undefined)[] = [];
		audio.registerProvider({
			...provider("fallback-provider"),
			supports: { platformIds: [source.platformId], quality: ["省流", "标准", "高质量", "无损", "Hi-Res"] },
			async fetch(input) {
				attempted.push(input.quality);
				if (input.quality === "标准") {
					return { ok: true, providerId: "fallback-provider", source, file: { name: "std.mp3", data: new ArrayBuffer(1) } };
				}
				return { ok: false, error: { category: "unavailable", message: "quality unavailable", retryable: true } };
			},
		});
		await expect(audio.fetch({ source, quality: "无损" })).resolves.toMatchObject({
			ok: true, providerId: "fallback-provider", file: { name: "std.mp3" },
		});
		expect(attempted).toEqual(["无损", "高质量", "标准"]);
		expect(warnSpy).toHaveBeenCalledOnce();
		expect(warnSpy.mock.calls[0][0]).toContain("无损");
		expect(warnSpy.mock.calls[0][0]).toContain("标准");
	} finally {
		warnSpy.mockRestore();
		handle.dispose();
	}
});

it("skips unsupported higher tiers and fails cleanly when all lower qualities fail", async () => {
	const { host: { audio }, handle } = createRealTrustedHost({ pluginId: "quality-exhausted" });
	const warnSpy = vi.spyOn(toast, "warn").mockImplementation(() => {});
	try {
		const attempted: (string | undefined)[] = [];
		audio.registerProvider({
			...provider("limited"),
			supports: { platformIds: [source.platformId], quality: ["标准", "高质量"] },
			async fetch(input) {
				attempted.push(input.quality);
				return { ok: false, error: { category: "unavailable", message: "unavailable", retryable: false } };
			},
		});
		const result = await audio.fetch({ source, quality: "Hi-Res" });
		expect(attempted).toEqual(["高质量", "标准"]);
		expect(result).toMatchObject({
			ok: false,
			error: { category: "unavailable", providerId: "limited", retryable: false },
		});
		if (!result.ok) expect(result.error.message).toContain("Hi-Res");
		expect(warnSpy).not.toHaveBeenCalled();
	} finally {
		warnSpy.mockRestore();
		handle.dispose();
	}
});

it("does not fall back to lower quality on non-unavailable errors", async () => {
	const { host: { audio }, handle } = createRealTrustedHost({ pluginId: "quality-no-fallback" });
	try {
		const attempted: (string | undefined)[] = [];
		audio.registerProvider({
			...provider("net-fail"),
			supports: { platformIds: [source.platformId], quality: ["标准", "高质量", "无损"] },
			async fetch(input) {
				attempted.push(input.quality);
				return { ok: false, error: { category: "network", message: "offline", retryable: true } };
			},
		});
		await expect(audio.fetch({ source, quality: "无损" })).resolves.toMatchObject({
			ok: false,
			error: { category: "network", providerId: "net-fail" },
		});
		expect(attempted).toEqual(["无损"]);
	} finally {
		handle.dispose();
	}
});
