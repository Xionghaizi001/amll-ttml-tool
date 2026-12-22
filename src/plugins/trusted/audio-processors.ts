import { type TrustedJsAudioProcessorV0, validateAudioProcessor } from "@amll-ttml-tool/plugin-sdk-js";
import { atom } from "jotai";
import { globalStore } from "$/states/store";

interface Registration {
	id: string;
	owner: string;
	processor: TrustedJsAudioProcessorV0;
	signal: AbortSignal;
}

const registrationsAtom = atom<Registration[]>([]);
export const audioProcessorsAtom = atom((get) => get(registrationsAtom));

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
