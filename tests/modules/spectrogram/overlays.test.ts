import { beforeEach, describe, expect, it } from "vitest";
import {
	registerSpectrogramOverlay,
	setSpectrogramOverlayNameByTrack,
	spectrogramOverlaysAtom,
	toggleSpectrogramOverlayVisibility,
	unregisterSpectrogramOverlaysByTrack,
} from "$/modules/spectrogram/states/overlays";
import { globalStore } from "$/states/store";

describe("spectrogram overlays store", () => {
	beforeEach(() => {
		globalStore.set(spectrogramOverlaysAtom, []);
	});

	it("assigns distinct palettes to unrelated custom track names", () => {
		const pcm = new Float32Array([0.1, -0.1, 0.2]);
		const first = registerSpectrogramOverlay({
			id: "track:a",
			trackId: "a",
			name: "合成器 A",
			owner: "plugin.a",
			sampleRate: 44100,
			duration: 1,
			pcm,
		});
		const second = registerSpectrogramOverlay({
			id: "track:b",
			trackId: "b",
			name: "鼓组 B",
			owner: "plugin.a",
			sampleRate: 44100,
			duration: 1,
			pcm,
		});

		expect(first.color).not.toBe(second.color);
	});

	it("shares the same palette for complementary stem and channel track names (zh & en)", () => {
		const pcm = new Float32Array([0.1, -0.1, 0.2]);
		const vocals = registerSpectrogramOverlay({
			id: "track:vocals",
			trackId: "vocals",
			name: "人声",
			owner: "plugin.a",
			sampleRate: 44100,
			duration: 1,
			pcm,
		});
		const inst = registerSpectrogramOverlay({
			id: "track:inst",
			trackId: "inst",
			name: "Instrumental",
			owner: "plugin.a",
			sampleRate: 44100,
			duration: 1,
			pcm,
		});
		const left = registerSpectrogramOverlay({
			id: "track:left",
			trackId: "left",
			name: "左声道",
			owner: "plugin.a",
			sampleRate: 44100,
			duration: 1,
			pcm,
		});
		const right = registerSpectrogramOverlay({
			id: "track:right",
			trackId: "right",
			name: "Right Channel",
			owner: "plugin.a",
			sampleRate: 44100,
			duration: 1,
			pcm,
		});

		expect(vocals.color).toBe(inst.color);
		expect(vocals.paletteId).toBe(inst.paletteId);
		expect(left.color).toBe(right.color);
		expect(left.paletteId).toBe(right.paletteId);
		expect(vocals.color).not.toBe(left.color);
	});

	it("registers overlays with distinct palettes, toggles visibility, renames, and cleans up by track", () => {
		const pcm = new Float32Array([0.1, -0.1, 0.2]);
		const first = registerSpectrogramOverlay({
			id: "track:vocals",
			trackId: "vocals",
			name: "人声频谱",
			owner: "plugin.a",
			sampleRate: 44100,
			duration: 1,
			pcm,
		});
		const second = registerSpectrogramOverlay({
			id: "track:inst",
			trackId: "inst",
			name: "伴奏频谱",
			owner: "plugin.a",
			sampleRate: 44100,
			duration: 1,
			pcm,
		});

		expect(first.visible).toBe(true);
		expect(second.visible).toBe(true);
		expect(first.color).toBe(second.color);
		expect(first.palette.byteLength).toBe(256 * 4);

		toggleSpectrogramOverlayVisibility("track:vocals");
		expect(
			globalStore
				.get(spectrogramOverlaysAtom)
				.find((item) => item.id === "track:vocals")?.visible,
		).toBe(false);

		setSpectrogramOverlayNameByTrack("vocals", "  主唱频谱  ");
		expect(
			globalStore
				.get(spectrogramOverlaysAtom)
				.find((item) => item.id === "track:vocals")?.name,
		).toBe("主唱频谱");

		unregisterSpectrogramOverlaysByTrack("vocals");
		expect(globalStore.get(spectrogramOverlaysAtom).map((i) => i.id)).toEqual([
			"track:inst",
		]);
	});

	it("validates overlay inputs", () => {
		const pcm = new Float32Array([0.1]);
		expect(() =>
			registerSpectrogramOverlay({
				id: "track:empty",
				trackId: "empty",
				name: "   ",
				owner: "plugin.a",
				sampleRate: 44100,
				duration: 1,
				pcm,
			}),
		).toThrow();
		expect(() =>
			registerSpectrogramOverlay({
				id: "track:empty",
				trackId: "empty",
				name: "Empty",
				owner: "plugin.a",
				sampleRate: 44100,
				duration: 0,
				pcm: new Float32Array(),
			}),
		).toThrow();
	});
});
