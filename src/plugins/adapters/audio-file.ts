import type { TrustedJsAudioFileV0 } from "@amll-ttml-tool/plugin-sdk-js";
import { getFileExtension } from "$/application/lyrics";

const AUDIO_EXTENSIONS = new Set([
	"flac",
	"wav",
	"m4a",
	"alac",
	"ape",
	"mac",
	"wv",
	"tta",
	"tak",
	"aiff",
	"aif",
	"aifc",
	"mp3",
	"aac",
	"mp4",
	"ogg",
	"oga",
	"opus",
	"wma",
	"asf",
	"mpc",
	"mpp",
	"mp+",
	"dsf",
	"ac3",
	"eac3",
	"dts",
	"dtshd",
	"thd",
	"mlp",
	"mka",
	"amr",
	"rm",
	"ra",
	"au",
	"snd",
	"caf",
	"w64",
	"iff",
	"8svx",
]);

export const isAudioFileExtension = (extension: string): boolean =>
	AUDIO_EXTENSIONS.has(extension.toLowerCase());

export const isValidAudioFile = (file: TrustedJsAudioFileV0) =>
	typeof file?.name === "string" &&
	isAudioFileExtension(getFileExtension(file.name)) &&
	file.data instanceof ArrayBuffer && file.data.byteLength > 0 &&
	(file.type === undefined || typeof file.type === "string");
