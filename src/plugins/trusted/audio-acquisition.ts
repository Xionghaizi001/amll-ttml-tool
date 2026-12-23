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
import { globalStore } from "$/states/store";
import { isValidAudioFile } from "../adapters/audio-file";
import { type planAudioRoute, runAudioProcessor } from "./audio-processors";
import { audioProviderPreferencesAtom, audioProvidersAtom } from "./audio-providers";

export const cancelledAudioFetch = (): TrustedJsAudioFetchResultV0 => ({
	ok: false,
	error: { category: "cancelled", message: "audio fetch cancelled", retryable: false },
});

export const fetchAudio = async (
	request: TrustedJsAudioFetchRequestV0,
): Promise<TrustedJsAudioFetchResultV0> => {
	if (request.signal?.aborted) return cancelledAudioFetch();
	const resolved = resolveAudioSource(request.source);
	const prefs = globalStore.get(audioProviderPreferencesAtom);
	const quality = request.quality ?? prefs?.quality;
	const matching = resolved && globalStore.get(audioProvidersAtom).filter(({ id, enabled, provider }) =>
		enabled && (request.providerId === undefined || id === request.providerId) &&
		resolved.matches(provider),
	);
	if (!resolved || !matching?.length)
		return { ok: false, error: { category: "unsupported-source", message: "no audio provider supports this source", retryable: false } };
	const candidates = matching.filter(({ provider }) =>
		quality === undefined || provider.supports.quality.includes(quality),
	);
	if (!candidates.length)
		return { ok: false, error: { category: "unavailable", message: `No matching audio provider supports quality: ${quality}`, providerId: request.providerId, retryable: false } };
	let last: TrustedJsAudioFetchResultV0 | undefined;
	for (const { id, provider, signal: registration } of candidates) {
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
				return { ...result, source: resolved.source, providerId: id };
			}
			last = failure(result.error);
			if (result.error.retryable !== true || !["unavailable", "network", "rate-limited", "provider-error"].includes(result.error.category)) return last;
		} catch {
			if (signal.aborted) return cancelledAudioFetch();
			return failure({ category: "provider-error", message: "audio provider failed", retryable: false });
		}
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
