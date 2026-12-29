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
	private engine: FFmpegAudioEngine | null = null;
	private playbackRate = 1;
	private stretchAlgorithm: StretchAlgorithm;
	private masterVolume = 0.5;
	private readonly trackEngines = new Map<string, FFmpegAudioEngine>();
	private readonly pendingTracks = new Map<string, FFmpegAudioEngine>();
	private _mixer: AudioMixer | null = null;
	private _mainGainNode: GainNode | null = null;
	private pendingEngine: FFmpegAudioEngine | null = null;
	private lastFile?: WeakRef<File>;
	private resetToken?: symbol;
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
		this.gainNode.gain.value = this.masterVolume;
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
		const currentTime = this.musicCurrentTime;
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
		if (this.engine?.pauseAt != null || this.host.getIsAuditioning()) {
			if (this.engine) this.engine.pauseAt = null;
			this.host.setIsAuditioning(false);
		}
	}
	//#endregion

	constructor(
		private readonly host: AudioEngineHostPort,
		private readonly runtime: AudioRuntimePort,
	) {
		super();

		this.stretchAlgorithm = host.getStretchAlgorithm();
		host.subscribeStretchAlgorithm((algorithm) => {
			this.algorithm = algorithm;
		});
	}

	private createEngine(gainNode: GainNode) {
		if (this.engine) return this.engine.createReplacement({ gainNode });
		const engine = new FFmpegAudioEngine({
			audioContext: this.ctx,
			gainNode,
			defaultAlgorithm: this.algorithm,
			assets: this.runtime.audioEngineAssets,
		});
		engine.tempo = this.playbackRate;
		return engine;
	}

	private setupEngineListeners(engine: FFmpegAudioEngine) {
		engine.addEventListener("play", () => {
			this.host.setPlaying(true);
			this.host.setEngineState(engine.state);
			this.startTick();
		});

		engine.addEventListener("pause", () => {
			this.host.setPlaying(false);
			this.host.setEngineState(engine.state);
			this.stopTick();
			this.emitTimeUpdate();
			this.clearAuditionState();
		});

		engine.addEventListener("timeupdate", () => {
			this.dispatchEvent(new Event("timeupdate"));
		});

		engine.addEventListener("ended", () => {
			this.host.setPlaying(false);
			this.stopTick();
			this.emitTimeUpdate();
			this.clearAuditionState();
		});

		engine.addEventListener("error", (e) => {
			this.host.setEngineState(engine.state);
			this.host.setError(e.detail.message);
			audioEngineLogger.error(e.detail.message);
			this.stopTick();
		});
	}

	//#region Playback APIs
	get musicLoaded() {
		const state = this.engine?.state;
		return state === "ready" || state === "playing" || state === "paused";
	}

	get audioTrackMetadata(): AudioTrackMetadata {
		return this._audioTrackMetadata;
	}

	get cover() {
		return this.engine?.cover ?? null;
	}

	get musicPlaying() {
		return this.engine?.state === "playing";
	}

	get musicCurrentTime() {
		return this.engine?.currentTime ?? 0;
	}

	get musicDuration() {
		return this.engine?.duration ?? 0;
	}

	get musicPlayBackRate() {
		return this.playbackRate;
	}
	set musicPlayBackRate(v: number) {
		if (!Number.isFinite(v)) return;
		this.playbackRate = Math.max(0.1, v);
		if (this.engine) this.engine.tempo = this.playbackRate;
		for (const trackEngine of this.trackEngines.values()) {
			trackEngine.tempo = this.playbackRate;
		}
	}

	get volume() {
		return this.masterVolume;
	}
	set volume(v: number) {
		if (!Number.isFinite(v)) return;
		this.masterVolume = Math.max(0, Math.min(1, v));
		if (this.gainNode) this.mixer.setMasterVolume(this.masterVolume);
		this.dispatchEvent(new Event("volume-change"));
	}

	get algorithm(): StretchAlgorithm {
		return this.stretchAlgorithm;
	}
	set algorithm(v: StretchAlgorithm) {
		this.stretchAlgorithm = v;
		if (this.engine) this.engine.algorithm = v;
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

		if (this.engine) this.engine.currentTime = targetTime;
		for (const trackEngine of this.trackEngines.values()) {
			trackEngine.currentTime = targetTime;
		}
	}

	async resumeMusic() {
		if (!this.engine) return;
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
		this.engine?.pause();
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
		if (!this.engine || !this.musicLoaded) {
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
		this.pendingTracks.get(id)?.destroy();
		this.pendingTracks.delete(id);
		const existing = this.trackEngines.get(id);
		if (existing) {
			existing.destroy();
			this.trackEngines.delete(id);
		}
		return this._mixer?.unregisterTrack(id) ?? false;
	}

	setTrackName(id: string, name: string): void {
		this.mixer.setTrackName(id, name);
	}

	setTrackVolume(id: string, volume: number): void {
		this.mixer.setTrackVolume(id, volume);
	}

	getTracks(): AudioTrackSnapshot[] {
		return this._mixer?.getTrackSnapshots() ?? [];
	}

	subscribeTracks(
		listener: (tracks: AudioTrackSnapshot[]) => void,
	): () => void {
		const onChange = () => listener(this.getTracks());
		this.addEventListener("tracks-change", onChange);
		return () => this.removeEventListener("tracks-change", onChange);
	}

	async loadTrack(id: string, src: File): Promise<AudioTrackSnapshot> {
		const channel = this.mixer.getTrack(id);
		if (!channel) {
			throw new Error(`Audio track not found: ${id}`);
		}
		this.pendingTracks.get(id)?.destroy();
		const next = this.createEngine(channel.gainNode);
		this.pendingTracks.set(id, next);
		try {
			await next.loadFile(src);
			if (this.pendingTracks.get(id) !== next) {
				throw new Error("Track audio load superseded");
			}
		} catch (error) {
			next.destroy();
			throw error instanceof Error ? error : new Error(getErrorMessage(error));
		} finally {
			if (this.pendingTracks.get(id) === next) this.pendingTracks.delete(id);
		}

		const prev = this.trackEngines.get(id);
		if (prev) {
			prev.pause();
			prev.destroy();
		}

		next.tempo = this.playbackRate;
		next.algorithm = this.algorithm;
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
	async resetAudioServices(): Promise<void> {
		const file = this.lastFile?.deref();
		const tracks = this.getTracks();
		const context = this._ctx;
		this.closeMusic();
		const token = Symbol();
		this.resetToken = token;
		for (const engine of this.pendingTracks.values()) engine.destroy();
		this.pendingTracks.clear();
		for (const engine of this.trackEngines.values()) engine.destroy();
		this.trackEngines.clear();
		this._mixer?.dispose();
		this._mixer = null;
		this._mainGainNode?.disconnect();
		this._mainGainNode = null;
		this.gainNode?.disconnect();
		this.gainNode = null;
		this._ctx = null;
		this.host.setError(null);
		this.host.resetAudioWorkers();

		try {
			const closing =
				context && context.state !== "closed"
					? context.close().catch((error) => {
							audioEngineLogger.warn("AudioContext close failed", error);
						})
					: undefined;
			// Keep plugin handles valid, without restoring their media.
			for (const track of tracks) this.registerTrack(track);
			await closing;
			if (this.resetToken === token && file) await this.loadMusic(file);
		} catch (error) {
			if (this.resetToken === token) this.host.setError(getErrorMessage(error));
		} finally {
			if (this.resetToken === token) this.resetToken = undefined;
		}
	}

	closeMusic(): void {
		this.resetToken = undefined;
		if (!this.engine && !this.pendingEngine) return;
		this.pauseMusic();
		this.stopTick();
		this.clearAuditionState();
		this.pendingEngine?.destroy();
		this.pendingEngine = null;
		this.engine?.destroy();
		this.engine = null;
		this.updateAudioTrackMetadata();
		this.host.setPlaying(false);
		this.host.setDuration(0);
		this.host.setError(null);
		this.host.setEngineState("idle");
		this.host.setLoadedAudio(new Blob());
		this.emitTimeUpdate();
	}

	async loadMusic(src: File): Promise<TTMLMetadata[]> {
		// Reuse WASM assets, but release the old decoder before opening the file.
		const next = this.createEngine(this.mainGain);
		this.closeMusic();
		this.pendingEngine = next;
		// Allow retry during decoding without keeping a closed file alive.
		this.lastFile = new WeakRef(src);
		this.host.setEngineState("loading");
		try {
			await next.loadFile(src);
			if (this.pendingEngine !== next) throw new Error("Audio load superseded");
		} catch (error) {
			const message = getErrorMessage(error);
			next.destroy();
			if (this.pendingEngine === next) {
				this.pendingEngine = null;
				this.host.setEngineState("idle");
				this.host.setError(message);
			}
			throw error instanceof Error ? error : new Error(message);
		}
		this.pendingEngine = null;
		if (next.tempo !== this.playbackRate) next.tempo = this.playbackRate;
		next.algorithm = this.algorithm;
		this.engine = next;
		this.setupEngineListeners(next);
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
			this.engine?.metadata || {},
			file,
		);
	}
}

export const audioEngine = new AudioEngineWrapper(
	jotaiAudioEngineHost,
	browserAudioRuntime,
);
