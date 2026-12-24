import { useCallback, useEffect, useRef, useState } from "react";
import type { AudioRuntimePort } from "$/modules/audio/ports/audio-runtime";
import { LRUCache } from "$/modules/spectrogram/utils/lru-cache";
import type {
	SpectrogramWorker,
	TileGenerationParams,
	WorkerResponse,
} from "$/modules/spectrogram/workers/types";
import { browserAudioRuntime } from "$/platform/audio/BrowserAudioRuntime";
import { spectrogramLogger } from "../logger";

const MAX_CACHED_TILES = 70;

export type TileEntry = {
	bitmap: ImageBitmap;
	width: number;
	height: number;
	gain: number;
	paletteId: string;
};

class SpectrogramWorkerClient {
	private worker: SpectrogramWorker;
	private reqIdCounter = 0;
	private pendingRequests = new Map<
		number,
		{
			resolve: (bmp: ImageBitmap) => void;
			reject: (err: Error) => void;
		}
	>();
	private onInitCompleteCallback?: () => void;

	constructor(runtime: AudioRuntimePort, onInitComplete?: () => void) {
		this.onInitCompleteCallback = onInitComplete;
		this.worker = runtime.createSpectrogramWorker();
		this.worker.onmessage = this.handleMessage.bind(this);
		this.worker.onerror = (event) => {
			const error = new Error(event.message || "Spectrogram worker failed");
			spectrogramLogger.error("频谱图 Worker 运行失败", error);
			for (const request of this.pendingRequests.values()) {
				request.reject(error);
			}
			this.pendingRequests.clear();
		};
	}

	private handleMessage(event: MessageEvent<WorkerResponse>) {
		const msg = event.data;
		if (msg.type === "INIT_COMPLETE") {
			this.onInitCompleteCallback?.();
		} else if (msg.type === "TILE_READY") {
			const request = this.pendingRequests.get(msg.reqId);
			if (request) {
				request.resolve(msg.imageBitmap);
				this.pendingRequests.delete(msg.reqId);
			} else {
				msg.imageBitmap.close();
			}
		} else if (msg.type === "ERROR") {
			const request = this.pendingRequests.get(msg.reqId);
			if (request) {
				spectrogramLogger.warn(`Worker Error req ${msg.reqId}:`, msg.message);
				request.reject(new Error(msg.message));
				this.pendingRequests.delete(msg.reqId);
			} else {
				// INIT uses reqId -1; do not silently discard failures that prevent
				// the worker from ever becoming ready and leave the canvas blank.
				spectrogramLogger.error("频谱图 Worker 初始化失败:", msg.message);
			}
		}
	}

	public getTile(params: TileGenerationParams): Promise<ImageBitmap> {
		const reqId = this.reqIdCounter++;
		return new Promise((resolve, reject) => {
			this.pendingRequests.set(reqId, { resolve, reject });
			this.worker.postMessage({
				type: "GET_TILE",
				reqId,
				params,
			});
		});
	}

	public initAudio(sampleRate: number, duration: number) {
		this.worker.postMessage({ type: "INIT", sampleRate, duration });
	}

	public initPcm(sampleRate: number, duration: number, pcm: Float32Array) {
		const copy = pcm.slice();
		this.worker.postMessage(
			{ type: "INIT_PCM", sampleRate, duration, pcm: copy },
			[copy.buffer],
		);
	}

	public releaseAudio() {
		this.worker.postMessage({ type: "RELEASE" });
	}

	public setPalette(palette: Uint8Array) {
		this.worker.postMessage({ type: "SET_PALETTE", palette });
	}

	public terminate() {
		this.worker.terminate();
		this.pendingRequests.clear();
	}
}

export interface SpectrogramPcmSource {
	sampleRate: number;
	duration: number;
	pcm: Float32Array;
}

export const useSpectrogramWorker = (
	pcmDataReady: boolean,
	durationInMs: number,
	paletteData: Uint8Array,
	runtime: AudioRuntimePort = browserAudioRuntime,
	pcmSource?: SpectrogramPcmSource,
) => {
	const clientRef = useRef<SpectrogramWorkerClient | null>(null);
	const [isWorkerReady, setIsWorkerReady] = useState(false);
	const tileCache = useRef<LRUCache<string, TileEntry>>(
		new LRUCache(MAX_CACHED_TILES, (_key, entry) => {
			entry.bitmap.close();
		}),
	);
	const activeRequests = useRef<Set<string>>(new Set());
	const [lastTileTimestamp, setLastTileTimestamp] = useState(0);

	const paletteDataRef = useRef(paletteData);
	useEffect(() => {
		paletteDataRef.current = paletteData;
		if (clientRef.current) {
			clientRef.current.setPalette(paletteData);
		}
	}, [paletteData]);

	useEffect(() => {
		const client = new SpectrogramWorkerClient(runtime, () => {
			setIsWorkerReady(true);
			setLastTileTimestamp(Date.now());
		});
		clientRef.current = client;

		if (paletteDataRef.current) {
			client.setPalette(paletteDataRef.current);
		}

		return () => client.terminate();
	}, [runtime]);

	useEffect(() => {
		if (pcmDataReady && clientRef.current && durationInMs > 0) {
			setIsWorkerReady(false);
			tileCache.current.clear();
			activeRequests.current.clear();

			if (pcmSource) {
				clientRef.current.initPcm(
					pcmSource.sampleRate,
					pcmSource.duration,
					pcmSource.pcm,
				);
			} else {
				const durationInSeconds = durationInMs / 1000;
				clientRef.current.initAudio(44100, durationInSeconds);
			}

			if (paletteDataRef.current) {
				clientRef.current.setPalette(paletteDataRef.current);
			}
		} else if (!pcmDataReady && clientRef.current) {
			setIsWorkerReady(false);
			clientRef.current.releaseAudio();
		}
	}, [pcmDataReady, durationInMs, pcmSource]);

	const requestTileIfNeeded = useCallback(
		async (params: TileGenerationParams) => {
			if (!clientRef.current || !isWorkerReady) return;

			const cacheKey = `tile-${params.tileIndex}`;
			const requestFingerprint = `${params.tileIndex}-w${params.tileWidthPx}-h${params.height}-g${params.gain}-p${params.paletteId}`;

			const cacheEntry = tileCache.current.get(cacheKey);

			const isStale =
				!cacheEntry ||
				cacheEntry.width < params.tileWidthPx ||
				cacheEntry.height !== params.height ||
				cacheEntry.gain !== params.gain ||
				cacheEntry.paletteId !== params.paletteId;

			if (isStale && !activeRequests.current.has(requestFingerprint)) {
				activeRequests.current.add(requestFingerprint);

				try {
					const bitmap = await clientRef.current.getTile(params);

					tileCache.current.set(cacheKey, {
						bitmap,
						width: params.tileWidthPx,
						height: params.height,
						gain: params.gain,
						paletteId: params.paletteId,
					});

					setLastTileTimestamp(Date.now());
				} catch (err) {
					spectrogramLogger.error("生成频谱图瓦片失败", err);
				} finally {
					activeRequests.current.delete(requestFingerprint);
				}
			}
		},
		[isWorkerReady],
	);

	return { tileCache, requestTileIfNeeded, lastTileTimestamp, isWorkerReady };
};
