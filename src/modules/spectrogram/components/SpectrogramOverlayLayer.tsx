import { useAtomValue } from "jotai";
import { memo, useMemo } from "react";
import { useSpectrogramWorker } from "$/modules/spectrogram/hooks/useSpectrogramWorker";
import { useVisibleSpectrogramTiles } from "$/modules/spectrogram/hooks/useVisibleSpectrogramTiles";
import {
	currentPaletteAtom,
	spectrogramOverlayDistinctColorsAtom,
} from "$/modules/spectrogram/states";
import type { SpectrogramOverlayEntry } from "$/modules/spectrogram/states/overlays";
import { TileComponent } from "./TileComponent";

export interface SpectrogramOverlayLayerProps {
	entry: SpectrogramOverlayEntry;
	containerWidth: number;
	gain: number;
	dataHeight: number;
	zoom: number;
	scrollLeft: number;
	container: HTMLDivElement | null;
}

export const SpectrogramOverlayLayer = memo(
	({
		entry,
		containerWidth,
		gain,
		dataHeight,
		zoom,
		scrollLeft,
		container,
	}: SpectrogramOverlayLayerProps) => {
		const useDistinctColors = useAtomValue(
			spectrogramOverlayDistinctColorsAtom,
		);
		const currentPalette = useAtomValue(currentPaletteAtom);
		const activePalette = useDistinctColors
			? entry.palette
			: currentPalette.data;
		const activePaletteId = useDistinctColors
			? entry.paletteId
			: currentPalette.id;

		const durationMs = entry.duration * 1000;
		const pcmSource = useMemo(
			() => ({
				sampleRate: entry.sampleRate,
				duration: entry.duration,
				pcm: entry.pcm,
			}),
			[entry.sampleRate, entry.duration, entry.pcm],
		);

		const { tileCache, requestTileIfNeeded, lastTileTimestamp } =
			useSpectrogramWorker(
				true,
				durationMs,
				activePalette,
				undefined,
				pcmSource,
			);

		const { visibleTiles } = useVisibleSpectrogramTiles({
			pcmDataReady: true,
			currentDurationMs: durationMs,
			containerWidth,
			gain,
			dataHeight,
			paletteId: activePaletteId,
			zoom,
			scrollLeft,
			lastTileTimestamp,
			tileCache,
			requestTileIfNeeded,
			container,
		});

		return (
			<>
				{visibleTiles.map((tile) => (
					<TileComponent
						key={`${entry.id}-${tile.tileId}`}
						{...tile}
						tileId={`${entry.id}-${tile.tileId}`}
						overlay
					/>
				))}
			</>
		);
	},
);
