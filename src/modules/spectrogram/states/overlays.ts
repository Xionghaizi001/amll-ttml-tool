import { atom } from "jotai";
import { generateOverlayPalette } from "$/modules/spectrogram/utils/colors";
import { globalStore } from "$/states/store";

export interface SpectrogramOverlayEntry {
	id: string;
	trackId: string;
	name: string;
	owner: string;
	sampleRate: number;
	duration: number;
	pcm: Float32Array;
	visible: boolean;
	color: string;
	paletteId: string;
	palette: Uint8Array;
}

const OVERLAY_THEMES = [
	{ hue: 28, color: "#ff8c38" },
	{ hue: 292, color: "#d65cff" },
	{ hue: 145, color: "#3ddc84" },
	{ hue: 48, color: "#ffd23f" },
	{ hue: 345, color: "#ff5c7c" },
	{ hue: 192, color: "#3ad2ff" },
] as const;

const SHARED_GROUP_THEMES = {
	stem: { hue: 28, color: "#ff8c38", paletteId: "overlay-shared-stem" },
	channel: { hue: 192, color: "#3ad2ff", paletteId: "overlay-shared-channel" },
} as const;

const STEM_NAME_RE =
	/(人声|伴奏|干声|原唱|原声)|\b(vocals?|voice|inst(?:rumental)?|accompaniment|backing|bgm|karaoke|off[\s_-]?vocal)\b/i;

const CHANNEL_NAME_RE =
	/(左声道|右声道)|\b(left(?:\s+channel)?|right(?:\s+channel)?|ch[\s_-]?[lr])\b/i;

function resolveOverlayTheme(
	name: string,
	fallbackIndex: number,
): { color: string; paletteId: string; palette: Uint8Array } {
	if (STEM_NAME_RE.test(name)) {
		const theme = SHARED_GROUP_THEMES.stem;
		return {
			color: theme.color,
			paletteId: theme.paletteId,
			palette: generateOverlayPalette(theme.hue),
		};
	}
	if (CHANNEL_NAME_RE.test(name)) {
		const theme = SHARED_GROUP_THEMES.channel;
		return {
			color: theme.color,
			paletteId: theme.paletteId,
			palette: generateOverlayPalette(theme.hue),
		};
	}
	const theme =
		OVERLAY_THEMES[
			((fallbackIndex % OVERLAY_THEMES.length) + OVERLAY_THEMES.length) %
				OVERLAY_THEMES.length
		];
	return {
		color: theme.color,
		paletteId: `overlay-${theme.hue}`,
		palette: generateOverlayPalette(theme.hue),
	};
}

export const spectrogramOverlaysAtom = atom<SpectrogramOverlayEntry[]>([]);

export interface RegisterSpectrogramOverlayInput {
	id: string;
	trackId: string;
	name: string;
	owner: string;
	sampleRate: number;
	duration: number;
	pcm: Float32Array;
}

export function registerSpectrogramOverlay(
	input: RegisterSpectrogramOverlayInput,
): SpectrogramOverlayEntry {
	const name = typeof input.name === "string" ? input.name.trim() : "";
	if (!name) {
		throw new Error("Spectrogram overlay name must be a non-empty string");
	}
	if (!input.id.trim()) {
		throw new Error("Spectrogram overlay id must be a non-empty string");
	}
	if (
		!Number.isFinite(input.sampleRate) ||
		input.sampleRate <= 0 ||
		!Number.isFinite(input.duration) ||
		input.duration <= 0 ||
		input.pcm.length === 0
	) {
		throw new Error("Spectrogram overlay PCM data must be non-empty");
	}

	const current = globalStore.get(spectrogramOverlaysAtom);
	const existing = current.find((item) => item.id === input.id);
	const themeIndex = existing ? current.indexOf(existing) : current.length;
	const resolvedTheme = resolveOverlayTheme(name, themeIndex);

	const entry: SpectrogramOverlayEntry = {
		id: input.id,
		trackId: input.trackId,
		name,
		owner: input.owner,
		sampleRate: input.sampleRate,
		duration: input.duration,
		pcm: input.pcm,
		visible: existing?.visible ?? true,
		color: resolvedTheme.color,
		paletteId: resolvedTheme.paletteId,
		palette: resolvedTheme.palette,
	};

	globalStore.set(
		spectrogramOverlaysAtom,
		existing
			? current.map((item) => (item.id === input.id ? entry : item))
			: [...current, entry],
	);
	return entry;
}

export function unregisterSpectrogramOverlay(id: string): void {
	globalStore.set(spectrogramOverlaysAtom, (current) =>
		current.filter((item) => item.id !== id),
	);
}

export function unregisterSpectrogramOverlaysByTrack(trackId: string): void {
	globalStore.set(spectrogramOverlaysAtom, (current) =>
		current.filter((item) => item.trackId !== trackId),
	);
}

export function toggleSpectrogramOverlayVisibility(id: string): void {
	globalStore.set(spectrogramOverlaysAtom, (current) =>
		current.map((item) =>
			item.id === id ? { ...item, visible: !item.visible } : item,
		),
	);
}

export function setSpectrogramOverlayNameByTrack(
	trackId: string,
	name: string,
): void {
	const trimmed = name.trim();
	if (!trimmed) return;
	globalStore.set(spectrogramOverlaysAtom, (current) =>
		current.map((item, index) =>
			item.trackId === trackId
				? {
						...item,
						name: trimmed,
						...resolveOverlayTheme(trimmed, index),
					}
				: item,
		),
	);
}
