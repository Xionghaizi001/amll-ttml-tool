import {
	type TrustedJsAudioFetchResultV0,
	type TrustedJsAudioProcessorResultV0,
	type TrustedJsAudioProcessorV0,
	resolveAudioProviderOptions,
	validateAudioProcessor,
} from "@amll-ttml-tool/plugin-sdk-js";
import { getFileExtension } from "$/application/lyrics";
import { atom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { globalStore } from "$/states/store";

interface Registration {
	id: string;
	owner: string;
	processor: TrustedJsAudioProcessorV0;
	signal: AbortSignal;
}

const registrationsAtom = atom<Registration[]>([]);
export const audioProcessorsAtom = atom((get) => get(registrationsAtom));
export const defaultAudioRouteAtom = atomWithStorage<string[]>(
	"defaultAudioRoute.v1", [], undefined, { getOnInit: true },
);

export async function runAudioProcessor(
	entry: Registration | undefined,
	input: Extract<TrustedJsAudioFetchResultV0, { ok: true }>,
	requestSignal: AbortSignal,
): Promise<TrustedJsAudioProcessorResultV0> {
	const failure = (
		category: Extract<TrustedJsAudioProcessorResultV0, { ok: false }>["error"]["category"],
		message: string,
	) => ({ ok: false as const, error: { category, message, retryable: false } });
	const cancelled = failure("cancelled", "Audio processing cancelled");
	if (requestSignal.aborted) return cancelled;
	if (!entry) return failure("processor-error", "Audio processor is unavailable");
	const { processor } = entry;
	const signal = AbortSignal.any([requestSignal, entry.signal]);
	if (signal.aborted) return cancelled;
	if (!processor.supports.inputExtensions.includes(getFileExtension(input.file.name)))
		return failure("unsupported-input", "Unsupported processor input format");

	const abort = Promise.withResolvers<TrustedJsAudioProcessorResultV0>();
	const onAbort = () => abort.resolve(cancelled);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const result = await Promise.race([processor.process({
			kind: "file", file: input.file, source: input.source, providerId: input.providerId,
			options: resolveAudioProviderOptions(processor), signal,
		}), abort.promise]);
		if (signal.aborted) return cancelled;
		if (result.ok === false) {
			const { category, message, retryable } = result.error;
			if (!["unsupported-input", "invalid-options", "invalid-audio", "cancelled", "processor-error"].includes(category) ||
				typeof message !== "string" || typeof retryable !== "boolean")
				return failure("processor-error", "Invalid processor error");
			return { ok: false, error: { category, message, retryable } };
		}
		if (result.ok !== true || typeof result.file?.name !== "string" ||
			!processor.supports.outputExtensions.includes(getFileExtension(result.file.name)))
			return failure("invalid-audio", "Invalid processor output format");
		return result;
	} catch {
		return signal.aborted ? cancelled : failure("processor-error", "Audio processor failed");
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

export function registerAudioProcessor(owner: string, processor: TrustedJsAudioProcessorV0) {
	validateAudioProcessor(processor);
	const id = processor.processorId;
	if (globalStore.get(registrationsAtom).some((entry) => entry.id === id))
		throw new Error(`Audio processor already registered: ${id}`);
	const controller = new AbortController();
	const entry = { id, owner, processor, signal: controller.signal };
	globalStore.set(registrationsAtom, (all) => [...all, entry]);
	return () => {
		globalStore.set(registrationsAtom, (all) => all.filter((item) => item !== entry));
		controller.abort();
	};
}
