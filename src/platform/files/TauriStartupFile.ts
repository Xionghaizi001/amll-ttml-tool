import { invoke } from "@tauri-apps/api/core";
import {
	type FilePickerPort,
	type HostOpenedFile,
	MAX_FILE_CHUNK_BYTES,
	type TextFileSaverPort,
} from "$/kernel/platform";
import { browserTextFileSaver } from "./BrowserFileDialog";

interface TauriFileGrant {
	id: string;
	name: string;
	writable: boolean;
}

const openGrantedFile = ({
	id,
	name,
	writable,
}: TauriFileGrant): HostOpenedFile => {
	const readChunk = async (offset: number, length: number) => {
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			!Number.isInteger(length) ||
			length < 0 ||
			length > MAX_FILE_CHUNK_BYTES
		) {
			throw new RangeError("Invalid file chunk range");
		}
		const chunk = await invoke<ArrayBuffer | number[]>(
			"read_session_file_chunk",
			{ id, offset, length },
		);
		return chunk instanceof ArrayBuffer ? chunk : Uint8Array.from(chunk).buffer;
	};

	return {
		name,
		readChunk,
		asFile: async () => {
			const chunks: ArrayBuffer[] = [];
			let offset = 0;
			for (;;) {
				const chunk = await readChunk(offset, MAX_FILE_CHUNK_BYTES);
				chunks.push(chunk);
				if (chunk.byteLength < MAX_FILE_CHUNK_BYTES) break;
				offset += chunk.byteLength;
			}
			return new File(chunks, name);
		},
		text: () => invoke("read_session_file_text", { id }),
		write: writable
			? (content) =>
					invoke(
						"write_session_file",
						typeof content === "string"
							? new TextEncoder().encode(content)
							: content,
						{ headers: { "x-amll-file-grant": id } },
					)
			: undefined,
		close: () => invoke("close_session_file", { id }),
	};
};

const pickSessionFile = async (options: {
	suggestedName?: string;
	writable?: boolean;
	extensions?: readonly string[];
}) => {
	const file = await invoke<TauriFileGrant | null>(
		"pick_session_file",
		options,
	);
	return file ? openGrantedFile(file) : null;
};

export const tauriFilePicker: FilePickerPort = {
	pickFile: (options) =>
		pickSessionFile({
			writable: options?.writable,
			extensions: options?.extensions,
		}),
};

export const tauriTextFileSaver: TextFileSaverPort = {
	pickSaveFile: ({ fileName }) => pickSessionFile({ suggestedName: fileName }),
	saveTextFile: browserTextFileSaver.saveTextFile,
};

export const getTauriStartupOpenedFile =
	async (): Promise<HostOpenedFile | null> => {
		if (!import.meta.env.TAURI_ENV_PLATFORM) return null;
		const file = await invoke<TauriFileGrant | null>("take_startup_file");
		return file ? openGrantedFile(file) : null;
	};
