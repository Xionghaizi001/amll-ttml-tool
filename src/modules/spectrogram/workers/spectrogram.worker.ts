import init, {
	generate_spectrogram_image,
	initThreadPool,
	SpectrogramConfig,
} from "$/modules/spectrogram/vendor";
import SpectrogramRayonWorker from "$/platform/audio/SpectrogramRayonWorker";
import { setRayonWorkerConstructor } from "$/modules/spectrogram/vendor/snippets/wasm-bindgen-rayon-38edf6e439f6d70d/src/workerHelpers.js";
import type { SpectrogramWorkerScope } from "$/modules/spectrogram/workers/types";
import { spectrogramLogger } from "../logger";

setRayonWorkerConstructor(SpectrogramRayonWorker);

const ctx: SpectrogramWorkerScope = self as SpectrogramWorkerScope;

let audioSampleRate: number = 0;
let audioDuration: number = 0;
let wasmInitialized: Promise<void> | null = null;
let currentPalette: Uint8Array | null = null;
let opfsAccessHandle: FileSystemSyncAccessHandle | null = null;
let inMemoryPcm: Float32Array | null = null;
let reusableBuffer = new Float32Array(441000);
let initGeneration = 0;

const opfsChannel = new BroadcastChannel("opfs-lock-channel");

async function initializeWasm() {
	if (!wasmInitialized) {
		wasmInitialized = (async () => {
			await init();
			await initThreadPool(navigator.hardwareConcurrency);
		})();
	}
	await wasmInitialized;
}

const waitForRetry = () => new Promise<void>((resolve) => setTimeout(resolve, 50));

async function openAudioCache(generation: number) {
	const rootDir = await navigator.storage.getDirectory();
	const fileHandle = await rootDir.getFileHandle("audio_cache.pcm");

	while (generation === initGeneration) {
		try {
			if (opfsAccessHandle) {
				opfsAccessHandle.close();
				opfsAccessHandle = null;
			}
			opfsAccessHandle = await fileHandle.createSyncAccessHandle();
			return true;
		} catch (error) {
			if ((error as DOMException).name !== "NoModificationAllowedError") {
				throw error;
			}
			// The analyzer may still be flushing the previous PCM file. Its handle
			// is released shortly after PCM_READY; retry instead of permanently
			// disabling the worker on this transient lock.
			await waitForRetry();
		}
	}

	return false;
}

ctx.onmessage = async (event) => {
	await initializeWasm();

	const msg = event.data;

	opfsChannel.onmessage = (e) => {
		if (e.data === "DEMAND_LOCK") {
			if (opfsAccessHandle) {
				opfsAccessHandle.close();
				opfsAccessHandle = null;
			}

			opfsChannel.postMessage("OPFS_RELEASED");
		}
	};

	switch (msg.type) {
		case "INIT": {
			const generation = ++initGeneration;
			audioSampleRate = msg.sampleRate;
			audioDuration = msg.duration;
			currentPalette = null;
			inMemoryPcm = null;

			try {
				const opened = await openAudioCache(generation);
				if (!opened) return;

				ctx.postMessage({ type: "INIT_COMPLETE" });
			} catch (e) {
				spectrogramLogger.error("Worker 无法打开 OPFS 缓存文件:", e);
				ctx.postMessage({
					type: "ERROR",
					reqId: -1,
					message: "无法打开音频缓存",
				});
			}
			break;
		}

		case "INIT_PCM": {
			initGeneration++;
			if (opfsAccessHandle) {
				opfsAccessHandle.close();
				opfsAccessHandle = null;
			}
			audioSampleRate = msg.sampleRate;
			audioDuration = msg.duration;
			inMemoryPcm = msg.pcm;
			ctx.postMessage({ type: "INIT_COMPLETE" });
			break;
		}

		case "RELEASE":
			initGeneration++;
			inMemoryPcm = null;
			if (opfsAccessHandle) {
				opfsAccessHandle.close();
				opfsAccessHandle = null;
			}
			opfsChannel.postMessage("OPFS_RELEASED");
			break;

		case "SET_PALETTE":
			currentPalette = msg.palette;
			break;

		case "GET_TILE": {
			const { reqId, params } = msg;

			if ((!opfsAccessHandle && !inMemoryPcm) || !audioSampleRate || !currentPalette) {
				ctx.postMessage({
					type: "ERROR",
					reqId,
					message: "Worker not ready",
				});
				return;
			}

			const { startTime, endTime, gain, tileWidthPx, height } = params;

			const startSample = Math.floor(startTime * audioSampleRate);
			const endSample = Math.ceil(endTime * audioSampleRate);
			const samplesToRead = endSample - startSample;

			const totalSamples = Math.ceil(audioDuration * audioSampleRate);

			if (startSample >= totalSamples) {
				ctx.postMessage({
					type: "ERROR",
					reqId,
					message: "Out of bounds",
				});
				return;
			}

			try {
				let audioSlice: Float32Array;
				if (inMemoryPcm) {
					const safeEnd = Math.min(endSample, inMemoryPcm.length);
					if (startSample >= safeEnd) {
						throw new Error("No data in PCM slice");
					}
					audioSlice = inMemoryPcm.subarray(startSample, safeEnd);
				} else if (opfsAccessHandle) {
					if (samplesToRead > reusableBuffer.length) {
						reusableBuffer = new Float32Array(samplesToRead);
					}

					const byteOffset = startSample * 4;
					const byteView = new Uint8Array(
						reusableBuffer.buffer,
						0,
						samplesToRead * 4,
					);

					const bytesRead = opfsAccessHandle.read(byteView, { at: byteOffset });
					const actualSamplesRead = bytesRead / 4;

					if (actualSamplesRead === 0) {
						throw new Error("No data read from OPFS");
					}

					audioSlice = new Float32Array(
						reusableBuffer.buffer,
						0,
						actualSamplesRead,
					);
				} else {
					throw new Error("Audio source not ready");
				}

				const FFT_SIZE = 1024;
				const HOP_LENGTH = 64;

				const config = new SpectrogramConfig(
					audioSampleRate,
					FFT_SIZE,
					HOP_LENGTH,
					tileWidthPx,
					height,
					gain,
				);

				const pixelData = generate_spectrogram_image(
					audioSlice,
					currentPalette,
					config,
				);

				config.free();

				const canvas = new OffscreenCanvas(tileWidthPx, height);
				const context = canvas.getContext("2d");
				if (!context) throw new Error("OffscreenCanvas context 失败");

				const imageData = new ImageData(
					new Uint8ClampedArray(pixelData),
					tileWidthPx,
					height,
				);
				context.putImageData(imageData, 0, 0);

				const imageBitmap = canvas.transferToImageBitmap();
				ctx.postMessage(
					{
						type: "TILE_READY",
						reqId,
						imageBitmap,
					},
					[imageBitmap],
				);
			} catch (e) {
				ctx.postMessage({
					type: "ERROR",
					reqId,
					message: (e as Error).message,
				});
			}
			break;
		}
	}
};
