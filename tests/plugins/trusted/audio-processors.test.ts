import type { TrustedJsAudioProcessorV0 } from "@amll-ttml-tool/plugin-sdk-js";
import { MockTrustedJsHost } from "@amll-ttml-tool/plugin-sdk-js/testing";
import { expect, it, vi } from "vitest";
import { audioProcessorsAtom } from "$/plugins/trusted/audio-processors";
import { globalStore } from "$/states/store";
import { createRealTrustedHost } from "./real-host-fixture";

const processor: TrustedJsAudioProcessorV0 = {
	processorId: "convert",
	name: "Convert",
	supports: { inputExtensions: ["mp3"], outputExtensions: ["wav"] },
	process: vi.fn(),
};

it("releases only the owning registration on disposal or unload", () => {
	const first = createRealTrustedHost({ pluginId: "first" });
	const second = createRealTrustedHost({ pluginId: "second" });
	try {
		const old = first.host.audio.registerProcessor(processor);
		const [entry] = globalStore.get(audioProcessorsAtom);
		expect(entry.owner).toBe("first");
		expect(() => second.host.audio.registerProcessor(processor)).toThrow(/already registered/);
		old.dispose();
		expect(entry.signal.aborted).toBe(true);
		second.host.audio.registerProcessor(processor);
		old.dispose();
		first.handle.dispose();
		const [current] = globalStore.get(audioProcessorsAtom);
		expect(current.signal.aborted).toBe(false);
		second.handle.dispose();
		expect(current.signal.aborted).toBe(true);
		expect(globalStore.get(audioProcessorsAtom)).toHaveLength(0);
		expect(() => second.host.audio.registerProcessor(processor)).toThrow();
		expect(processor.process).not.toHaveBeenCalled();
	} finally {
		first.handle.dispose();
		second.handle.dispose();
	}
});

it("rejects invalid declarations and stale handles in the mock host", () => {
	const host = new MockTrustedJsHost({ pluginId: "mock" });
	const { registerProcessor } = host.audio;
	expect(() => registerProcessor({
		...processor, supports: { ...processor.supports, inputExtensions: [".MP3"] },
	})).toThrow();
	expect(() => registerProcessor({
		...processor, options: [{ id: "mode", label: "Mode", type: "select", defaultValue: "a", choices: [] }],
	})).toThrow();
	const old = registerProcessor(processor);
	old.dispose();
	registerProcessor(processor);
	old.dispose();
	expect(() => registerProcessor(processor)).toThrow(/already registered/);
	host.dispose();
	expect(() => registerProcessor(processor)).toThrow(/disposed/);
});
