import { describe, expect, it, vi } from "vitest";
import { AudioMixer } from "$/modules/audio/audio-mixer";

function createFakeAudioContext() {
	const createdGains: Array<{
		gain: {
			value: number;
			setTargetAtTime: ReturnType<typeof vi.fn>;
		};
		connect: ReturnType<typeof vi.fn>;
		disconnect: ReturnType<typeof vi.fn>;
	}> = [];
	const ctx = {
		currentTime: 1.5,
		destination: {},
		createGain: () => {
			const node = {
				gain: {
					value: 1,
					setTargetAtTime: vi.fn(),
				},
				connect: vi.fn(),
				disconnect: vi.fn(),
			};
			createdGains.push(node);
			return node;
		},
	} as unknown as AudioContext;
	const masterGain = ctx.createGain();
	masterGain.gain.value = 0.5;
	return { ctx, masterGain, createdGains };
}

describe("AudioMixer", () => {
	it("registers named tracks connected to masterGain and emits snapshots", () => {
		const { ctx, masterGain, createdGains } = createFakeAudioContext();
		const mixer = new AudioMixer(ctx, masterGain);
		const listener = vi.fn();
		const unsub = mixer.subscribe(listener);

		const trackA = mixer.registerTrack({
			id: "plugin.vocals",
			name: "人声",
			owner: "plugin",
			volume: 0.8,
		});
		const trackB = mixer.registerTrack({
			id: "plugin.inst",
			name: "伴奏",
			owner: "plugin",
		});

		expect(trackA.gainNode.gain.value).toBe(0.8);
		expect(trackA.gainNode.connect).toHaveBeenCalledWith(masterGain);
		expect(trackB.gainNode.gain.value).toBe(1);
		expect(trackB.gainNode.connect).toHaveBeenCalledWith(masterGain);
		expect(createdGains).toHaveLength(3);
		expect(listener).toHaveBeenCalledTimes(2);
		expect(mixer.getTrackSnapshots()).toEqual([
			{
				id: "plugin.vocals",
				name: "人声",
				owner: "plugin",
				volume: 0.8,
				loaded: false,
				duration: 0,
			},
			{
				id: "plugin.inst",
				name: "伴奏",
				owner: "plugin",
				volume: 1,
				loaded: false,
				duration: 0,
			},
		]);

		unsub();
		mixer.dispose();
	});

	it("updates track name, track volume, master volume, and disconnects on unregister", () => {
		const { ctx, masterGain } = createFakeAudioContext();
		const mixer = new AudioMixer(ctx, masterGain);
		const listener = vi.fn();
		mixer.subscribe(listener);

		const track = mixer.registerTrack({
			id: "plugin.bgm",
			name: "BGM",
			owner: "plugin",
		});

		mixer.setTrackName("plugin.bgm", "  背景音乐  ");
		expect(mixer.getTrackSnapshots()[0].name).toBe("背景音乐");

		mixer.setTrackVolume("plugin.bgm", 1.5);
		expect(mixer.getTrackSnapshots()[0].volume).toBe(1);
		expect(track.gainNode.gain.setTargetAtTime).toHaveBeenLastCalledWith(
			1,
			1.5,
			0.05,
		);

		mixer.setTrackVolume("plugin.bgm", -0.2);
		expect(mixer.getTrackSnapshots()[0].volume).toBe(0);

		mixer.setMasterVolume(0.3);
		expect(mixer.masterVolume).toBe(0.3);
		expect(masterGain.gain.setTargetAtTime).toHaveBeenCalledWith(
			0.3,
			1.5,
			0.05,
		);

		mixer.setTrackMediaState("plugin.bgm", { loaded: true, duration: 120 });
		expect(mixer.getTrackSnapshots()[0]).toMatchObject({
			loaded: true,
			duration: 120,
		});

		expect(mixer.unregisterTrack("plugin.bgm")).toBe(true);
		expect(track.gainNode.disconnect).toHaveBeenCalledTimes(1);
		expect(mixer.getTrackSnapshots()).toEqual([]);
	});

	it("rejects reserved, empty, duplicate, or invalid track declarations", () => {
		const { ctx, masterGain } = createFakeAudioContext();
		const mixer = new AudioMixer(ctx, masterGain);

		expect(() =>
			mixer.registerTrack({ id: "main", name: "Main", owner: "plugin" }),
		).toThrow(/reserved/);
		expect(() =>
			mixer.registerTrack({ id: "", name: "Empty", owner: "plugin" }),
		).toThrow();
		expect(() =>
			mixer.registerTrack({ id: "t1", name: "   ", owner: "plugin" }),
		).toThrow();
		expect(() =>
			mixer.registerTrack({
				id: "t1",
				name: "Track 1",
				owner: "plugin",
				volume: Number.NaN,
			}),
		).toThrow();

		mixer.registerTrack({ id: "t1", name: "Track 1", owner: "plugin" });
		expect(() =>
			mixer.registerTrack({ id: "t1", name: "Dup", owner: "plugin" }),
		).toThrow(/already registered/);
	});
});
