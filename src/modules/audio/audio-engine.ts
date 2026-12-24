import { jotaiAudioEngineHost } from "$/modules/audio/adapters/jotai-audio-engine-host";
import {
	AudioMixer,
	type AudioTrackSnapshot,
	type RegisterAudioTrackOptions,
} from "$/modules/audio/audio-mixer";
import type { AudioEngineHostPort } from "$/modules/audio/ports/audio-engine-host";
import type { AudioRuntimePort } from "$/modules/audio/ports/audio-runtime";
import {
	type AudioTrackMetadata,
	parseAudioTrackMetadata,
} from "$/modules/audio/utils/index.ts";
import { FFmpegAudioEngine } from "$/modules/ffmpeg/index.ts";
import type { StretchAlgorithm } from "$/modules/ffmpeg/types.ts";
import { getErrorMessage } from "$/modules/ffmpeg/utils";
import { browserAudioRuntime } from "$/platform/audio/BrowserAudioRuntime";
import type { TTMLMetadata } from "$/types/ttml";
import { createLogger } from "$/utils/logger";

export const audioEngineLogger = createLogger("AudioEngine");

export type {
	AudioTrackMetadata,
	AudioTrackSnapshot,
	RegisterAudioTrackOptions,
};

export class AudioEngineWrapper extends EventTarget {
	private engine: FFmpegAudioEngine;
	private readonly trackEngines = new Map<string, FFmpegAudioEngine>();
	private readonly trackLoadIds = new Map<string, number>();
	private _mixer: AudioMixer | null = null;
	private _mainGainNode: GainNode | null = null;
	private loadId = 0;
	private _audioTrackMetadata: AudioTrackMetadata = {
		titles: [],
		artists: [],
		albums: [],
		composers: [],
		isrcs: [],
		fileName: "",
	};

	//#region Audio context basics
	private _ctx: AudioContext | null = null;
	get ctx() {
		if (this._ctx) return this._ctx;
		this._ctx = this.runtime.createAudioContext();
		return this._ctx;
	}

	private gainNode: GainNode | null = null;
	private get gain() {
		if (this.gainNode) return this.gainNode;
		this.gainNode = this.ctx.createGain();
		this.gainNode.gain.value = 0.5;
		this.gainNode.connect(this.ctx.destination);
		return this.gainNode;
	}

	private get mainGain() {
		if (this._mainGainNode) return this._mainGainNode;
		this._mainGainNode = this.ctx.createGain();
		this._mainGainNode.gain.value = 1;
		this._mainGainNode.connect(this.gain);
		return this._mainGainNode;
	}

	private get mixer() {
		if (this._mixer) return this._mixer;
		this._mixer = new AudioMixer(this.ctx, this.gain);
		this._mixer.subscribe((tracks) => {
			this.host.setTracks?.(tracks);
			this.dispatchEvent(new Event("tracks-change"));
		});
		return this._mixer;
	}
	//#endregion

	//#region Progress Emitter
	private timeUpdateListeners = new Set<(time: number) => void>();
	private tickRafId: number | null = null;

	onTimeUpdate(callback: (time: number) => void) {
		this.timeUpdateListeners.add(callback);
	}

	offTimeUpdate(callback: (time: number) => void) {
		this.timeUpdateListeners.delete(callback);
	}

	private emitTimeUpdate() {
		const currentTime = this.engine.currentTime;
		this.timeUpdateListeners.forEach((fn) => {
			fn(currentTime);
		});
	}

	private tick = () => {
		if (!this.musicPlaying) return;

		this.emitTimeUpdate();

		this.tickRafId = requestAnimationFrame(this.tick);
	};

	private startTick() {
		if (this.tickRafId === null) {
			this.tickRafId = requestAnimationFrame(this.tick);
		}
	}

	private stopTick() {
		if (this.tickRafId !== null) {
			cancelAnimationFrame(this.tickRafId);
			this.tickRafId = null;
		}
	}

	private clearAuditionState() {
		if (this.engine.pauseAt !== null || this.host.getIsAuditioning()) {
			this.engine.pauseAt = null;
			this.host.setIsAuditioning(false);
		}
	}
	//#endregion

	constructor(
		private readonly host: AudioEngineHostPort,
		private readonly runtime: AudioRuntimePort,
	) {
		super();

		this.engine = new FFmpegAudioEngine({
			audioContext: this.ctx,
			gainNode: this.mainGain,
			defaultAlgorithm: host.getStretchAlgorithm(),
			assets: runtime.audioEngineAssets,
		});

		host.subscribeStretchAlgorithm((algorithm) => {
			this.engine.algorithm = algorithm;
			for (const trackEngine of this.trackEngines.values()) {
				trackEngine.algorithm = algorithm;
			}
		});
	}

	private setupEngineListeners() {
		this.engine.addEventListener("play", () => {
			this.host.setPlaying(true);
			this.host.setEngineState(this.engine.state);
			this.startTick();
		});

		this.engine.addEventListener("pause", () => {
			this.host.setPlaying(false);
			this.host.setEngineState(this.engine.state);
			this.stopTick();
			this.emitTimeUpdate();
			this.clearAuditionState();
		});

		this.engine.addEventListener("timeupdate", () => {
			this.dispatchEvent(new Event("timeupdate"));
		});

		this.engine.addEventListener("ended", () => {
			this.host.setPlaying(false);
			this.stopTick();
			this.emitTimeUpdate();
			this.clearAuditionState();
		});

		this.engine.addEventListener("error", (e) => {
			this.host.setEngineState(this.engine.state);
			this.host.setError(e.detail.message);
			audioEngineLogger.error(e.detail.message);
			this.stopTick();
		});
	}

	//#region Playback APIs
	get musicLoaded() {
		return (
			this.engine.state === "ready" ||
			this.engine.state === "playing" ||
			this.engine.state === "paused"
		);
	}

	get audioTrackMetadata(): AudioTrackMetadata {
		return this._audioTrackMetadata;
	}

	get cover() {
		return this.engine.cover;
	}

	get musicPlaying() {
		return this.engine.state === "playing";
	}

	get musicCurrentTime() {
		return this.engine.currentTime;
	}

	get musicDuration() {
		return this.engine.duration;
	}

	get musicPlayBackRate() {
		return this.engine.rate;
	}
	set musicPlayBackRate(v: number) {
		this.engine.tempo = v;
		for (const trackEngine of this.trackEngines.values()) {
			trackEngine.tempo = v;
		}
	}

	get volume() {
		return this.mixer.masterVolume;
	}
	set volume(v: number) {
		this.mixer.setMasterVolume(v);
		this.dispatchEvent(new Event("volume-change"));
	}

	get algorithm(): StretchAlgorithm {
		return this.engine.algorithm;
	}
	set algorithm(v: StretchAlgorithm) {
		this.engine.algorithm = v;
		for (const trackEngine of this.trackEngines.values()) {
			trackEngine.algorithm = v;
		}
	}

	get ctxCurrentTime() {
		return this.ctx.currentTime;
	}
	get ctxBaseLatency() {
		return this.ctx.baseLatency;
	}
	get ctxOutputLatency() {
		return this.ctx.outputLatency;
	}

	playNode(node: AudioScheduledSourceNode, when?: number, stop?: number) {
		node.connect(this.gain);
		node.start(when);
		node.addEventListener("ended", () => node.disconnect());
		if (stop) node.stop(stop);
	}

	private clampMusicTime(offset: number) {
		if (!Number.isFinite(offset)) return 0;
		return Math.max(0, Math.min(offset, this.musicDuration || offset));
	}

	seekMusic(offset: number) {
		this.clearAuditionState();
		const targetTime = this.clampMusicTime(offset);

		if (!this.musicPlaying) {
			this.timeUpdateListeners.forEach((fn) => {
				fn(targetTime);
			});
		}

		this.engine.currentTime = targetTime;
		for (const trackEngine of this.trackEngines.values()) {
			trackEngine.currentTime = targetTime;
		}
	}

	async resumeMusic() {
		this.clearAuditionState();
		const currentTime = this.musicCurrentTime;
		const playTasks: Promise<void>[] = [this.engine.play()];
		for (const trackEngine of this.trackEngines.values()) {
			trackEngine.currentTime = currentTime;
			playTasks.push(trackEngine.play());
		}
		await Promise.all(playTasks);
	}

	pauseMusic() {
		this.engine.pause();
		for (const trackEngine of this.trackEngines.values()) {
			trackEngine.pause();
		}
	}

	/**
	 * 试听一个音频片段
	 *
	 * @param startTimeInSeconds 音频片段的开始时间
	 * @param endTimeInSeconds 音频片段的结束时间
	 * @returns
	 */
	auditionRange(startTimeInSeconds: number, endTimeInSeconds: number) {
		if (!this.musicLoaded) {
			audioEngineLogger.warn("音频未加载, 无法预览音频");
			return;
		}

		const durationInSeconds = endTimeInSeconds - startTimeInSeconds;
		if (durationInSeconds <= 0) return;

		this.engine.pauseAt = endTimeInSeconds;
		this.host.setIsAuditioning(true);

		this.engine.currentTime = startTimeInSeconds;
		this.engine.play();
		for (const trackEngine of this.trackEngines.values()) {
			trackEngine.pauseAt = endTimeInSeconds;
			trackEngine.currentTime = startTimeInSeconds;
			void trackEngine.play();
		}
	}
	//#endregion

	//#region Multi-track Mixer APIs
	registerTrack(options: RegisterAudioTrackOptions): AudioTrackSnapshot {
		const channel = this.mixer.registerTrack(options);
		return {
			id: channel.id,
			name: channel.name,
			owner: channel.owner,
			volume: channel.volume,
			loaded: channel.loaded,
			duration: channel.duration,
		};
	}

	unregisterTrack(id: string): boolean {
		this.trackLoadIds.delete(id);
		const existing = this.trackEngines.get(id);
		if (existing) {
			existing.destroy();
			this.trackEngines.delete(id);
		}
		return this.mixer.unregisterTrack(id);
	}

	setTrackName(id: string, name: string): void {
		this.mixer.setTrackName(id, name);
	}

	setTrackVolume(id: string, volume: number): void {
		this.mixer.setTrackVolume(id, volume);
	}

	getTracks(): AudioTrackSnapshot[] {
		return this.mixer.getTrackSnapshots();
	}

	subscribeTracks(
		listener: (tracks: AudioTrackSnapshot[]) => void,
	): () => void {
		return this.mixer.subscribe(listener);
	}

	async loadTrack(id: string, src: File): Promise<AudioTrackSnapshot> {
		const channel = this.mixer.getTrack(id);
		if (!channel) {
			throw new Error(`Audio track not found: ${id}`);
		}
		const loadId = (this.trackLoadIds.get(id) ?? 0) + 1;
		this.trackLoadIds.set(id, loadId);

		const next = this.engine.createReplacement({ gainNode: channel.gainNode });
		try {
			await next.loadFile(src);
			if (
				this.trackLoadIds.get(id) !== loadId ||
				this.mixer.getTrack(id) !== channel
			) {
				throw new Error("Track audio load superseded");
			}
		} catch (error) {
			next.destroy();
			throw error instanceof Error ? error : new Error(getErrorMessage(error));
		}

		const prev = this.trackEngines.get(id);
		if (prev) {
			prev.pause();
			prev.destroy();
		}

		next.tempo = this.engine.tempo;
		next.algorithm = this.engine.algorithm;
		this.trackEngines.set(id, next);
		this.mixer.setTrackMediaState(id, {
			loaded: true,
			duration: next.duration,
		});

		if (this.musicLoaded) {
			next.currentTime = this.musicCurrentTime;
		}
		if (this.musicPlaying) {
			await next.play();
		}

		const updated = this.mixer.getTrack(id);
		if (!updated) {
			throw new Error(`Audio track not found: ${id}`);
		}
		return {
			id: updated.id,
			name: updated.name,
			owner: updated.owner,
			volume: updated.volume,
			loaded: updated.loaded,
			duration: updated.duration,
		};
	}
	//#endregion

	//#region Load
	async loadMusic(src: File): Promise<TTMLMetadata[]> {
		const id = ++this.loadId;
		// loadFile resets its decoder. Keep the live session until the new one is ready.
		const next = this.engine.createReplacement();
		this.host.setEngineState("loading");
		try {
			await next.loadFile(src);
			if (id !== this.loadId) throw new Error("Audio load superseded");
		} catch (error) {
			const message = getErrorMessage(error);
			next.destroy();
			if (id === this.loadId) {
				this.host.setEngineState(this.engine.state);
				this.host.setError(message);
			}
			throw error instanceof Error ? error : new Error(message);
		}
		this.pauseMusic();
		this.clearAuditionState();
		if (next.tempo !== this.engine.tempo) next.tempo = this.engine.tempo;
		if (next.volume !== this.engine.volume) next.volume = this.engine.volume;
		next.algorithm = this.engine.algorithm;
		this.engine.destroy();
		this.engine = next;
		this.setupEngineListeners();
		this.updateAudioTrackMetadata(src);
		this.host.setError(null);
		this.host.setLoadedAudio(src);
		this.host.setDuration((next.duration * 1000) | 0);
		this.host.setEngineState(next.state);

		return this.mapAudioMetadataToTTML();
	}

	private mapAudioMetadataToTTML(): TTMLMetadata[] {
		const mapping: { key: keyof AudioTrackMetadata; targetKey: string }[] = [
			{ key: "titles", targetKey: "musicName" },
			{ key: "artists", targetKey: "artists" },
			{ key: "albums", targetKey: "album" },
			{ key: "composers", targetKey: "songwriter" },
			{ key: "isrcs", targetKey: "isrc" },
		];

		const result: TTMLMetadata[] = [];
		for (const { key, targetKey } of mapping) {
			const values = this._audioTrackMetadata[key];
			if (Array.isArray(values) && values.length > 0) {
				result.push({
					key: targetKey,
					value: [...values],
				});
			}
		}
		return result;
	}
	//#endregion

	private updateAudioTrackMetadata(file?: File) {
		this._audioTrackMetadata = parseAudioTrackMetadata(
			this.engine.metadata || {},
			file,
		);
	}
}

export const audioEngine = new AudioEngineWrapper(
	jotaiAudioEngineHost,
	browserAudioRuntime,
);
