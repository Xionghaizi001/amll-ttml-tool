import type {
	PluginLyricTrackV0,
	PluginRubySegmentV0,
} from "@amll-ttml-tool/plugin-api";
import type { LyricLine } from "$/types/ttml";
import type { AmllLyricLine } from "./types/amll";
import type {
	BackgroundVocal,
	SubLyricContent,
	TTMLResult,
} from "./types/ttml";

function forEachLine<T>(
	result: TTMLResult,
	lines: readonly T[],
	copy: (raw: BackgroundVocal, line: T) => void,
) {
	let index = 0;
	for (const raw of result.lines) {
		copy(raw, lines[index++]);
		if (raw.backgroundVocal) copy(raw.backgroundVocal, lines[index++]);
	}
}

function readTrack<T>(
	entries: { language?: string; value: T }[],
	isActive: (value: T) => boolean,
): PluginLyricTrackV0<T> | undefined {
	if (!entries.length) return;
	const tracks = new Map(
		entries.map(({ language, value }) => [language || "und", value]),
	);
	const active = [...tracks].find(([, value]) => isActive(value));
	if (active) tracks.delete(active[0]);
	return {
		...(active && { activeLanguage: active[0] }),
		alternatives: Array.from(tracks, ([language, value]) => ({
			language,
			value,
		})),
	};
}

function timedRomanization(
	words: readonly {
		romanWord?: string;
		startTime: number;
		endTime: number;
	}[],
): PluginRubySegmentV0[] {
	return words.flatMap(({ romanWord, startTime, endTime }) =>
		romanWord?.trim() ? [{ text: romanWord, startTime, endTime }] : [],
	);
}

export function readLocalizedLyrics(
	result: TTMLResult,
	lines: AmllLyricLine[],
) {
	forEachLine(result, lines, (raw, line) => {
		const translation = readTrack(
			(raw.translations ?? []).map(({ language, text }) => ({
				language,
				value: text,
			})),
			(text) => text === line.translatedLyric,
		);
		const romans = raw.romanizations ?? [];
		const lineRomans = romans.filter(({ words }) => !words?.length);
		if (!line.romanLyric && lineRomans.length)
			line.romanLyric = lineRomans[0].text;
		const romanization = readTrack(
			lineRomans.map(({ language, text }) => ({ language, value: text })),
			(text) => text === line.romanLyric,
		);
		const hasTimedRomans = romans.some(({ words }) => words?.length);
		if (hasTimedRomans && !line.words.some((word) => word.romanWord?.trim())) {
			const timed = romans.find(({ words }) => words?.length)?.words ?? [];
			const available = [...timed];
			const matched = line.words.map((word) => {
				if (!word.word.trim()) return undefined;
				const index = available.findIndex(
					({ startTime, endTime }) =>
						startTime === word.startTime && endTime === word.endTime,
				);
				return index < 0 ? undefined : available.splice(index, 1)[0].text;
			});
			if (!available.length)
				matched.forEach((text, index) => {
					if (text !== undefined) line.words[index].romanWord = text;
				});
		}
		const liveWords = timedRomanization(line.words);
		const wordRomanization = readTrack(
			romans.flatMap(({ language, words }) =>
				words?.length
					? [
							{
								language,
								value: words.map(({ text, startTime, endTime }) => ({
									text,
									startTime,
									endTime,
								})),
							},
						]
					: [],
			),
			(words) =>
				words.length === liveWords.length &&
				words.every(
					(word, index) =>
						word.text === liveWords[index].text &&
						word.startTime === liveWords[index].startTime &&
						word.endTime === liveWords[index].endTime,
				),
		);
		if (translation || romanization || wordRomanization)
			line.localized = {
				...(translation && { translation }),
				...(romanization && { romanization }),
				...(wordRomanization && { wordRomanization }),
			};
	});
}

function writeTrack<T>(track: PluginLyricTrackV0<T>, live: T) {
	const values = new Map(
		track.alternatives.map(({ language, value }) => [language, value]),
	);
	if (track.activeLanguage) values.delete(track.activeLanguage);
	const ordered = track.activeLanguage
		? [[track.activeLanguage, live] as const, ...values]
		: [...values];
	return ordered.map(([language, value]) => ({
		language: language === "und" ? undefined : language,
		value,
	}));
}

function writeText(
	track: PluginLyricTrackV0<string>,
	live: string,
): SubLyricContent[] {
	return writeTrack(track, live).flatMap(({ language, value }) =>
		value.trim() ? [{ language, text: value }] : [],
	);
}

export function applyLocalizedLyrics(result: TTMLResult, lines: LyricLine[]) {
	const languages = new Set([result.metadata.language]);
	const collisions: SubLyricContent[] = [];
	forEachLine(result, lines, (raw, line) => {
		for (const entry of [
			...(raw.translations ?? []),
			...(raw.romanizations ?? []),
		])
			languages.add(entry.language);
		const localized = line.localized;
		if (!localized) return;
		if (localized.translation)
			raw.translations = writeText(localized.translation, line.translatedLyric);
		for (const entry of raw.translations ?? []) languages.add(entry.language);
		if (!localized.romanization && !localized.wordRomanization) return;

		const base = raw.romanizations ?? [];
		const text = localized.romanization
			? writeText(localized.romanization, line.romanLyric)
			: base.filter(({ words }) => !words?.length);
		const tokens = line.words.filter(({ word }) => word.trim());
		const timed = localized.wordRomanization
			? writeTrack(localized.wordRomanization, timedRomanization(line.words))
					.filter(({ value }) => value.length)
					.map(({ language, value }) => {
						const useTokenTimes =
							value.length === tokens.length &&
							value.every(
								({ startTime, endTime }) => startTime === 0 && endTime === 0,
							);
						return {
							language,
							text: value.map((word) => word.text).join(""),
							words: value.map((word, index) => ({
								text: word.text,
								startTime: Math.max(
									0,
									Math.round((useTokenTimes ? tokens[index] : word).startTime),
								),
								endTime: Math.max(
									0,
									Math.round((useTokenTimes ? tokens[index] : word).endTime),
								),
							})),
						};
					})
			: base.filter(({ words }) => words?.length);
		raw.romanizations = [...timed, ...text];
		for (const entry of raw.romanizations) languages.add(entry.language);
		for (const entry of text) {
			if (timed.some(({ language }) => language === entry.language))
				collisions.push(entry);
		}
	});
	// The generator groups romanizations by language and keeps one per line.
	// Give colliding line text its own group, then restore the original TTML language.
	const aliases = new Map<string | undefined, string>();
	let index = 0;
	for (const entry of collisions) {
		const language = entry.language;
		let alias = aliases.get(language);
		if (!alias) {
			do {
				alias = `x-amll-tmp-${++index}`;
			} while (languages.has(alias));
			aliases.set(language, alias);
		}
		entry.language = alias;
	}
	return (xml: string) => {
		for (const [language, alias] of aliases) {
			const escaped = language
				?.replaceAll("&", "&amp;")
				.replaceAll('"', "&quot;")
				.replaceAll("<", "&lt;")
				.replaceAll(">", "&gt;");
			const attribute = escaped ? ` xml:lang="${escaped}"` : "";
			xml = xml.replaceAll(
				`<transliteration xml:lang="${alias}"`,
				() => `<transliteration${attribute}`,
			);
			xml = xml.replaceAll(
				`<span ttm:role="x-roman" xml:lang="${alias}"`,
				() => `<span ttm:role="x-roman"${attribute}`,
			);
		}
		return xml;
	};
}
