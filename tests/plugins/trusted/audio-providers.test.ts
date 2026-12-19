import type { TrustedJsAudioProviderV0 } from "@amll-ttml-tool/plugin-sdk-js";
import { expect, it, vi } from "vitest";
import { audioProviderPreferencesAtom } from "$/plugins/trusted/audio-providers";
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
