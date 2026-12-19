import { openDB, type DBSchema } from "idb";
import { getFileExtension } from "$/application/lyrics";
import { isAudioFileExtension } from "$/plugins/adapters/lyric-file-flow";

export interface LibraryFolder {
	id: string;
	handle: FileSystemDirectoryHandle;
	paths: string[];
}

interface LibraryDatabase extends DBSchema {
	folders: { key: string; value: LibraryFolder };
}

export function openLibrary() {
	return openDB<LibraryDatabase>("amll-local-library", 1, {
		upgrade(db) {
			db.createObjectStore("folders", { keyPath: "id" });
		},
	});
}

export async function scanFolder(handle: FileSystemDirectoryHandle) {
	const paths: string[] = [];
	async function visit(directory: FileSystemDirectoryHandle, prefix: string) {
		for await (const entry of directory.values()) {
			const path = prefix + entry.name;
			if (entry.kind === "directory") await visit(entry, `${path}/`);
			else if (
				entry.name.includes(".") &&
				isAudioFileExtension(getFileExtension(entry.name))
			)
				paths.push(path);
		}
	}
	await visit(handle, "");
	return paths.sort();
}
