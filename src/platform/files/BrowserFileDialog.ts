import saveFile from "save-file";
import {
	type FilePickerOptions,
	type FilePickerPort,
	type HostOpenedFile,
	MAX_FILE_CHUNK_BYTES,
	type SaveTextFileInput,
	type TextFileSaverPort,
} from "$/kernel/platform";

const toAcceptAttribute = (options?: FilePickerOptions): string => {
	const entries = (options?.accept ?? []).map((entry) =>
		entry.includes("/") ? entry : `.${entry}`,
	);
	// 与既有行为保持一致：始终允许用户选择任意文件（例如扩展名不规范的歌词）。
	return [...entries, "*/*"].join(",");
};

const browserFile = (
	name: string,
	getFile: () => Promise<File>,
): HostOpenedFile => ({
	name,
	asFile: getFile,
	text: async () => (await getFile()).text(),
	readChunk: async (offset, length) => {
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			!Number.isInteger(length) ||
			length < 0 ||
			length > MAX_FILE_CHUNK_BYTES
		)
			throw new RangeError("Invalid file chunk range");
		return (await getFile()).slice(offset, offset + length).arrayBuffer();
	},
});

const browserFileHandle = (handle: FileSystemFileHandle): HostOpenedFile => {
	let active = true;
	const requireHandle = () => {
		if (!active) throw new Error("File is closed");
		return handle;
	};
	return {
		...browserFile(handle.name, async () => requireHandle().getFile()),
		requestWrite: async () => {
			if (
				(await requireHandle().requestPermission({ mode: "readwrite" })) !==
				"granted"
			) {
				throw new DOMException(
					"File write permission was denied",
					"NotAllowedError",
				);
			}
		},
		write: async (content) => {
			const stream = await requireHandle().createWritable();
			try {
				await stream.write(content);
				requireHandle();
				await stream.close();
			} catch (error) {
				await stream.abort().catch(() => undefined);
				throw error;
			}
		},
		close: async () => {
			active = false;
		},
	};
};

export const browserFilePicker: FilePickerPort = {
	pickFile: async (options) => {
		const extensions = options?.extensions?.map(
			(extension): `.${string}` => `.${extension}`,
		);
		if (
			options?.writable !== false &&
			typeof window.showOpenFilePicker === "function"
		) {
			try {
				const [handle] = await window.showOpenFilePicker(
					extensions?.length
						? {
								excludeAcceptAllOption: true,
								types: [
									{
										description: extensions.join(", "),
										// A private MIME type keeps the browser from inferring extra suffixes.
										accept: { "application/x-amll-file": extensions },
									},
								],
							}
						: undefined,
				);
				return browserFileHandle(handle);
			} catch (error) {
				if (error instanceof DOMException && error.name === "AbortError")
					return null;
				if (!(error instanceof DOMException && error.name === "SecurityError"))
					throw error;
			}
		}
		if (options?.writable)
			throw new Error("This browser does not support writable file handles");
		return new Promise((resolve) => {
			const input = document.createElement("input");
			input.type = "file";
			input.accept = extensions?.join(",") ?? toAcceptAttribute(options);
			input.onchange = () => {
				const file = input.files?.[0];
				resolve(file ? browserFile(file.name, async () => file) : null);
			};
			input.oncancel = () => resolve(null);
			input.click();
		});
	},
};

/** 基于 anchor 下载（save-file 包）的文本保存实现，Web 与 Tauri WebView 通用。 */
export const browserTextFileSaver: TextFileSaverPort = {
	get pickSaveFile(): TextFileSaverPort["pickSaveFile"] {
		if (
			typeof window === "undefined" ||
			typeof window.showSaveFilePicker !== "function"
		)
			return undefined;
		return async ({ fileName }) => {
			try {
				return browserFileHandle(
					await window.showSaveFilePicker({ suggestedName: fileName }),
				);
			} catch (error) {
				if (error instanceof DOMException && error.name === "AbortError")
					return null;
				throw error;
			}
		};
	},
	saveTextFile: async ({ fileName, content, mimeType }: SaveTextFileInput) => {
		const blob = new Blob([content], { type: mimeType ?? "text/plain" });
		await saveFile(blob, fileName);
	},
};
