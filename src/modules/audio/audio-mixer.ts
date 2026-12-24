export interface AudioTrackSnapshot {
	id: string;
	name: string;
	owner: string;
	volume: number;
	loaded: boolean;
	duration: number;
}

export interface AudioTrackChannel extends AudioTrackSnapshot {
	readonly gainNode: GainNode;
}

export interface RegisterAudioTrackOptions {
	id: string;
	name: string;
	owner: string;
	volume?: number;
}

function clampVolume(value: number): number {
	return Math.max(0, Math.min(1, value));
}

function normalizeTrackName(name: string): string {
	const trimmed = typeof name === "string" ? name.trim() : "";
	if (!trimmed) {
		throw new Error("Audio track name must be a non-empty string");
	}
	return trimmed;
}

/**
 * Simple Web Audio mixer that routes multiple named tracks through per-track
 * GainNodes into a shared master GainNode connected to the destination.
 */
export class AudioMixer {
	private readonly tracks = new Map<string, AudioTrackChannel>();
	private readonly listeners = new Set<(tracks: AudioTrackSnapshot[]) => void>();
	private _masterVolume: number;

	constructor(
		private readonly ctx: AudioContext,
		public readonly masterGain: GainNode,
	) {
		this._masterVolume = clampVolume(
			Number.isFinite(masterGain.gain.value) ? masterGain.gain.value : 0.5,
		);
	}

	get masterVolume(): number {
		return this._masterVolume;
	}

	setMasterVolume(volume: number): void {
		if (!Number.isFinite(volume)) return;
		this._masterVolume = clampVolume(volume);
		this.masterGain.gain.setTargetAtTime(
			this._masterVolume,
			this.ctx.currentTime,
			0.05,
		);
	}

	registerTrack(options: RegisterAudioTrackOptions): AudioTrackChannel {
		const id = typeof options?.id === "string" ? options.id.trim() : "";
		if (!id) {
			throw new Error("Audio track id must be a non-empty string");
		}
		if (id === "main") {
			throw new Error('Audio track id "main" is reserved');
		}
		if (this.tracks.has(id)) {
			throw new Error(`Audio track already registered: ${id}`);
		}
		const name = normalizeTrackName(options.name);
		const volume =
			options.volume === undefined
				? 1
				: Number.isFinite(options.volume)
					? clampVolume(options.volume)
					: (() => {
							throw new Error("Audio track volume must be a finite number");
						})();

		const gainNode = this.ctx.createGain();
		gainNode.gain.value = volume;
		gainNode.connect(this.masterGain);

		const channel: AudioTrackChannel = {
			id,
			name,
			owner: options.owner,
			volume,
			loaded: false,
			duration: 0,
			gainNode,
		};
		this.tracks.set(id, channel);
		this.emit();
		return channel;
	}

	unregisterTrack(id: string): boolean {
		const channel = this.tracks.get(id);
		if (!channel) return false;
		channel.gainNode.disconnect();
		this.tracks.delete(id);
		this.emit();
		return true;
	}

	setTrackName(id: string, name: string): void {
		const channel = this.tracks.get(id);
		if (!channel) {
			throw new Error(`Audio track not found: ${id}`);
		}
		const normalized = normalizeTrackName(name);
		if (channel.name === normalized) return;
		channel.name = normalized;
		this.emit();
	}

	setTrackVolume(id: string, volume: number): void {
		const channel = this.tracks.get(id);
		if (!channel) {
			throw new Error(`Audio track not found: ${id}`);
		}
		if (!Number.isFinite(volume)) {
			throw new Error("Audio track volume must be a finite number");
		}
		const clamped = clampVolume(volume);
		channel.volume = clamped;
		channel.gainNode.gain.setTargetAtTime(clamped, this.ctx.currentTime, 0.05);
		this.emit();
	}

	setTrackMediaState(
		id: string,
		state: { loaded: boolean; duration: number },
	): void {
		const channel = this.tracks.get(id);
		if (!channel) return;
		if (
			channel.loaded === state.loaded &&
			channel.duration === state.duration
		) {
			return;
		}
		channel.loaded = state.loaded;
		channel.duration = state.duration;
		this.emit();
	}

	getTrack(id: string): AudioTrackChannel | undefined {
		return this.tracks.get(id);
	}

	getTrackSnapshots(): AudioTrackSnapshot[] {
		return [...this.tracks.values()].map(
			({ id, name, owner, volume, loaded, duration }) => ({
				id,
				name,
				owner,
				volume,
				loaded,
				duration,
			}),
		);
	}

	subscribe(listener: (tracks: AudioTrackSnapshot[]) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	dispose(): void {
		for (const channel of this.tracks.values()) {
			channel.gainNode.disconnect();
		}
		this.tracks.clear();
		this.listeners.clear();
	}

	private emit(): void {
		const snapshot = this.getTrackSnapshots();
		for (const listener of this.listeners) {
			listener(snapshot);
		}
	}
}
