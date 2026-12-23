import type { TrustedJsAudioProviderV0, TrustedJsAudioQualityV0 } from "@amll-ttml-tool/plugin-sdk-js";
import { atom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { globalStore } from "$/states/store";

interface AudioProviderPreferences {
	disabled: string[];
	order: string[];
	preferred?: string;
	quality?: TrustedJsAudioQualityV0;
	providerOptions?: Record<string, Record<string, boolean | string>>;
}

export const audioProviderPreferencesAtom = atomWithStorage<AudioProviderPreferences>(
	"audioProviderPreferences.v1",
	{ disabled: [], order: [] },
	undefined,
	{ getOnInit: true },
);

interface Registration {
	id: string;
	owner: string;
	provider: TrustedJsAudioProviderV0;
	signal: AbortSignal;
	priority: number;
	icon?: string;
}

const registrationsAtom = atom<Registration[]>([]);

export const audioProvidersAtom = atom((get) => {
	const prefs = get(audioProviderPreferencesAtom);
	const disabled = new Set(Array.isArray(prefs?.disabled) ? prefs.disabled : []);
	const order = Array.isArray(prefs?.order) ? prefs.order : [];
	const rank = (id: string) => {
		if (id === prefs?.preferred) return -1;
		const index = order.indexOf(id);
		return index < 0 ? order.length : index;
	};
	return get(registrationsAtom)
		.map((entry) => ({ ...entry, enabled: !disabled.has(entry.id) }))
		.sort((a, b) =>
			rank(a.id) - rank(b.id) ||
			b.priority - a.priority ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
		);
});

export function registerAudioProvider(owner: string, provider: TrustedJsAudioProviderV0, icon?: string) {
	const id = provider?.providerId;
	const priority = provider?.priority ?? 0;
	if (!id || !provider.name || !provider.supports?.quality?.length ||
		typeof provider.fetch !== "function" || !Number.isFinite(priority))
		throw new Error("Invalid audio provider declaration");
	if (globalStore.get(registrationsAtom).some((entry) => entry.id === id))
		throw new Error(`Audio provider already registered: ${id}`);
	const controller = new AbortController();
	const entry = { id, owner, provider, priority, signal: controller.signal, icon };
	globalStore.set(registrationsAtom, (all) => [...all, entry]);
	return () => {
		globalStore.set(registrationsAtom, (all) => all.filter((item) => item !== entry));
		controller.abort();
	};
}
