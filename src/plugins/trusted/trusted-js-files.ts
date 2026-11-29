import { normalizeFileExtensions } from "@amll-ttml-tool/plugin-api";
import type { TrustedJsFilesV0 } from "@amll-ttml-tool/plugin-sdk-js";
import type { FilePickerOptions, HostOpenedFile } from "$/kernel/platform";

export interface TrustedJsFilePort {
	getDocumentSessionSignal(): AbortSignal;
	pickFile(
		options: FilePickerOptions,
		pluginId: string,
		signal: AbortSignal,
		warnOnWildcard: boolean,
	): Promise<HostOpenedFile | null>;
}

export const createTrustedJsFiles = (
	port: TrustedJsFilePort,
	{
		pluginId,
		allowed,
		lifecycle,
		fileExtensions,
		development,
	}: {
		pluginId: string;
		allowed: boolean;
		lifecycle: AbortSignal;
		fileExtensions?: readonly string[];
		development: boolean;
	},
): TrustedJsFilesV0 => {
	let closeCurrent: (() => Promise<void>) | undefined;
	let picking = false;
	return {
		open: async (request = {}) => {
			lifecycle.throwIfAborted();
			if (!allowed) throw new Error("File access requires files.local");
			const options = typeof request === "string" ? { mode: request } : request;
			if (!options || typeof options !== "object" || Array.isArray(options))
				throw new TypeError("Invalid file open options");
			const {
				mode = "read",
				extensions: requestedExtensions = fileExtensions,
			} = options;
			if (mode !== "read" && mode !== "readwrite")
				throw new TypeError("Invalid file access mode");
			if (picking) throw new Error("A file selection is already in progress");
			let extensions =
				requestedExtensions === undefined
					? undefined
					: normalizeFileExtensions(requestedExtensions);
			const wildcard = extensions?.includes("*.*") ?? false;
			if (wildcard) extensions = undefined;
			const signal = AbortSignal.any([
				lifecycle,
				port.getDocumentSessionSignal(),
			]);
			const writable = mode === "readwrite";
			picking = true;
			let selected: HostOpenedFile | null;
			try {
				selected = await port.pickFile(
					{ writable, extensions },
					pluginId,
					signal,
					development && wildcard,
				);
			} finally {
				picking = false;
			}
			if (!selected) return null;
			if (signal.aborted) {
				await selected.close?.();
				return null;
			}
			const name = selected.name.toLowerCase();
			if (
				extensions &&
				!extensions.some((extension) => name.endsWith(`.${extension}`))
			) {
				await selected.close?.();
				throw new Error(
					"The selected file does not match the requested extensions",
				);
			}
			if (!selected.readChunk || (writable && !selected.write)) {
				await selected.close?.();
				throw new Error(
					"The selected file does not support the requested access",
				);
			}
			void closeCurrent?.().catch(() => undefined);
			let file: HostOpenedFile | undefined = selected;
			let writing = false;
			const requireFile = () => {
				if (!file) throw new Error("File access has expired");
				return file;
			};
			const close = async () => {
				const previous = file;
				file = undefined;
				if (closeCurrent === close) closeCurrent = undefined;
				signal.removeEventListener("abort", onAbort);
				await previous?.close?.();
			};
			const onAbort = () => void close().catch(() => undefined);
			closeCurrent = close;
			signal.addEventListener("abort", onAbort, { once: true });
			return {
				name: selected.name,
				readChunk: async (offset, length) => {
					const target = requireFile();
					if (!target.readChunk)
						throw new Error("File cannot be read in chunks");
					const data = await target.readChunk(offset, length);
					requireFile();
					return data;
				},
				write: async (data) => {
					const target = requireFile();
					if (!writable || !target.write)
						throw new Error("File was opened read-only");
					if (typeof data !== "string" && !(data instanceof ArrayBuffer)) {
						throw new TypeError("File data must be a string or ArrayBuffer");
					}
					if (writing) throw new Error("A file write is already in progress");
					writing = true;
					try {
						await target.requestWrite?.();
						requireFile();
						await target.write(data);
					} finally {
						writing = false;
					}
				},
				close,
			};
		},
	};
};
