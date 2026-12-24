import {
	type TrustedJsAudioAcquireResultV0,
	type TrustedJsAudioFetchRequestV0,
	type TrustedJsAudioFetchResultV0,
	type TrustedJsAudioFileV0,
	type TrustedJsAudioV0,
	fetchAudioFromProvider,
	resolveAudioProviderOptions,
	resolveAudioSource,
} from "@amll-ttml-tool/plugin-sdk-js";
import i18next from "i18next";
import { globalStore } from "$/states/store";
import { isValidAudioFile } from "../adapters/audio-file";
import { toast } from "../adapters/notifications";
import { type planAudioRoute, runAudioProcessor } from "./audio-processors";
import {
	audioProviderPreferencesAtom,
	audioProvidersAtom,
	getAudioQualityFallbackOrder,
} from "./audio-providers";

export interface AudioFetchProgress {
	receivedBytes: number;
	totalBytes: number | undefined;
	/** Bytes per second, undefined until enough data/time has elapsed. */
	bytesPerSecond: number | undefined;
}

type DownloadProgressListener = (
	receivedBytes: number,
	totalBytes: number | undefined,
) => void;

const downloadProgressListeners = new Map<string, Set<DownloadProgressListener>>();

export function subscribePluginDownloadProgress(
	pluginId: string,
	listener: DownloadProgressListener,
) {
	let listeners = downloadProgressListeners.get(pluginId);
	if (!listeners) {
		listeners = new Set();
		downloadProgressListeners.set(pluginId, listeners);
	}
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0) downloadProgressListeners.delete(pluginId);
	};
}

export function emitPluginDownloadProgress(
	pluginId: string,
	receivedBytes: number,
	totalBytes: number | undefined,
) {
	const listeners = downloadProgressListeners.get(pluginId);
	if (!listeners) return;
	for (const listener of listeners) {
		try {
			listener(receivedBytes, totalBytes);
		} catch {}
	}
}

export const cancelledAudioFetch = (): TrustedJsAudioFetchResultV0 => ({
	ok: false,
	error: { category: "cancelled", message: "audio fetch cancelled", retryable: false },
});

export const fetchAudio = async (
	request: TrustedJsAudioFetchRequestV0,
	options?: { onProgress?: (progress: AudioFetchProgress) => void },
): Promise<TrustedJsAudioFetchResultV0> => {
	if (request.signal?.aborted) return cancelledAudioFetch();
	const resolved = resolveAudioSource(request.source);
	const prefs = globalStore.get(audioProviderPreferencesAtom);
	const requestedQuality = request.quality ?? prefs?.quality;
	const matching = resolved && globalStore.get(audioProvidersAtom).filter(({ id, enabled, provider }) =>
		enabled && (request.providerId === undefined || id === request.providerId) &&
		resolved.matches(provider),
	);
	if (!resolved || !matching?.length)
		return { ok: false, error: { category: "unsupported-source", message: "no audio provider supports this source", retryable: false } };
	const qualityTiers = getAudioQualityFallbackOrder(requestedQuality);
	let last: Extract<TrustedJsAudioFetchResultV0, { ok: false }> | undefined;
	let triedAnyTier = false;
	for (const quality of qualityTiers) {
		if (request.signal?.aborted) return cancelledAudioFetch();
		const candidates = matching.filter(({ provider }) =>
			quality === undefined || provider.supports.quality.includes(quality),
		);
		if (!candidates.length) continue;
		triedAnyTier = true;
		let allUnavailable = true;
		for (const { id, owner, provider, signal: registration } of candidates) {
			if (request.signal?.aborted) return cancelledAudioFetch();
			if (!globalStore.get(audioProvidersAtom).some((entry) => entry.signal === registration && entry.enabled))
				continue;
			const signal = request.signal ? AbortSignal.any([request.signal, registration]) : registration;
			const started = performance.now();
			const failure = (error: Extract<TrustedJsAudioFetchResultV0, { ok: false }>["error"]) => {
				console.debug("Audio fetch failed", {
					providerId: id, category: error.category, elapsedMs: performance.now() - started,
				});
				return { ok: false as const, error: { ...error, providerId: id } };
			};
			let sampleTime = started;
			let sampleBytes = 0;
			let lastReceived = 0;
			let smoothedSpeed: number | undefined;
			const unsubscribe = options?.onProgress
				? subscribePluginDownloadProgress(owner, (receivedBytes, totalBytes) => {
						if (signal.aborted) return;
						const now = performance.now();
						if (receivedBytes < lastReceived) {
							sampleTime = now;
							sampleBytes = 0;
							smoothedSpeed = undefined;
						}
						lastReceived = receivedBytes;
						const elapsed = now - sampleTime;
						if (elapsed >= 200) {
							const instant = ((receivedBytes - sampleBytes) * 1000) / elapsed;
							smoothedSpeed =
								smoothedSpeed === undefined
									? instant
									: smoothedSpeed * 0.65 + instant * 0.35;
							sampleTime = now;
							sampleBytes = receivedBytes;
						} else if (smoothedSpeed === undefined && now - started > 0 && receivedBytes > 0) {
							smoothedSpeed = (receivedBytes * 1000) / (now - started);
						}
						options.onProgress?.({
							receivedBytes,
							totalBytes,
							bytesPerSecond: smoothedSpeed,
						});
					})
				: undefined;
			try {
				const result = await fetchAudioFromProvider(provider, {
					source: { ...resolved.source },
					quality,
					options: resolveAudioProviderOptions(provider, request.options, prefs?.providerOptions?.[id]),
					signal,
				});
				if (signal.aborted) return cancelledAudioFetch();
				if (result.ok) {
					if (!isValidAudioFile(result.file))
						return failure({ category: "invalid-audio", message: "provider returned an invalid audio file", retryable: false });
					if (requestedQuality !== undefined && quality !== undefined && quality !== requestedQuality) {
						toast.warn(
							i18next.isInitialized
								? i18next.t("audioFetch.qualityFallback", {
										defaultValue: "请求音质「{requested}」不可用，已自动回退至「{actual}」",
										requested: requestedQuality,
										actual: quality,
									})
								: `请求音质「${requestedQuality}」不可用，已自动回退至「${quality}」`,
						);
					}
					return { ...result, source: resolved.source, providerId: id };
				}
				last = failure(result.error);
				if (result.error.category === "unavailable") continue;
				allUnavailable = false;
				if (result.error.retryable !== true || !["network", "rate-limited", "provider-error"].includes(result.error.category)) return last;
			} catch {
				if (signal.aborted) return cancelledAudioFetch();
				return failure({ category: "provider-error", message: "audio provider failed", retryable: false });
			} finally {
				unsubscribe?.();
			}
		}
		if (!allUnavailable && last) return last;
	}
	if (requestedQuality !== undefined) {
		return {
			ok: false,
			error: {
				category: "unavailable",
				message: i18next.isInitialized
					? i18next.t("audioFetch.qualityUnavailable", {
							defaultValue: "请求音质「{quality}」及所有更低音质均不可用",
							quality: requestedQuality,
						})
					: `请求音质「${requestedQuality}」及所有更低音质均不可用`,
				providerId: request.providerId ?? last?.error.providerId,
				retryable: triedAnyTier && last?.error.retryable === true,
			},
		};
	}
	return last ?? { ok: false, error: { category: "unavailable", message: "audio providers unavailable", retryable: true } };
};

export function toAudioFile(file: TrustedJsAudioFileV0) {
	return new File([file.data], file.name, { type: file.type });
}

export type FetchedAudio = Extract<TrustedJsAudioFetchResultV0, { ok: true }>;

// The dialog pauses after fetch for confirmation. SDK requests snapshot the plan before fetch.
export async function finishAudioAcquisition(
	fetched: FetchedAudio,
	plan: ReturnType<typeof planAudioRoute>,
	signal: AbortSignal,
	load?: TrustedJsAudioV0["load"],
	routedFiles?: WeakSet<TrustedJsAudioFileV0>,
): Promise<TrustedJsAudioAcquireResultV0> {
	const completedSteps: ["fetch", ...{ processorId: string }[]] = ["fetch"];
	let file = fetched.file;
	for (const { id: processorId, entry } of plan) {
		const result = await runAudioProcessor(entry, { ...fetched, file }, signal);
		if (!result.ok)
			return { ...result, failedStep: "process", processorId, completedSteps };
		file = result.file;
		completedSteps.push({ processorId });
	}
	if (routedFiles) {
		// Providers may reuse their file object across requests.
		file = { ...file };
		routedFiles.add(file);
	}
	if (!load) return { ...fetched, file, completedSteps };
	if (signal.aborted)
		return {
			ok: false, failedStep: "load", completedSteps,
			error: { code: "cancelled", message: "audio acquisition cancelled before load" },
		};
	const loaded = await load(file);
	if (!loaded.ok)
		return { ...loaded, failedStep: "load", completedSteps };
	return { ...fetched, file, completedSteps: [...completedSteps, "load"] };
}
