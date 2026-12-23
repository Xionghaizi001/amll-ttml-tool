import { openDB, type DBSchema } from "idb";
import { getFileExtension } from "$/application/lyrics";
import { isAudioFileExtension } from "$/plugins/adapters/lyric-file-flow";
import { parseBlob } from "music-metadata";

export interface LibraryTrack {
	path: string;
	fileName: string;
	title: string;
}

export interface LibraryFolder {
	id: string;
	handle: FileSystemDirectoryHandle;
	paths: string[];
	tracks?: LibraryTrack[];
}

interface LibraryDatabase extends DBSchema {
	folders: { key: string; value: LibraryFolder };
}

export function openLibrary() {
	return openDB<LibraryDatabase>("amll-local-library", 2, {
		upgrade(db) {
			if (!db.objectStoreNames.contains("folders"))
				db.createObjectStore("folders", { keyPath: "id" });
		},
	});
}

export async function scanFolder(handle: FileSystemDirectoryHandle) {
	const paths: string[] = [];
	const tracks: LibraryTrack[] = [];
	async function visit(directory: FileSystemDirectoryHandle, prefix: string) {
		for await (const entry of directory.values()) {
			const path = prefix + entry.name;
			if (entry.kind === "directory") await visit(entry, `${path}/`);
			else if (
				entry.name.includes(".") &&
				isAudioFileExtension(getFileExtension(entry.name))
			) {
				paths.push(path);
				let title = entry.name.slice(0, entry.name.lastIndexOf("."));
				try {
					const file = await (
						await directory.getFileHandle(entry.name)
					).getFile();
					const metadata = await parseBlob(file, { duration: false });
					const taggedTitle = metadata.common.title?.trim();
					if (taggedTitle) title = taggedTitle;
				} catch {
					// Keep the filename as the searchable title when tags cannot be read.
				}
				tracks.push({ path, fileName: entry.name, title });
			}
		}
	}
	await visit(handle, "");
	paths.sort();
	tracks.sort((a, b) => a.path.localeCompare(b.path));
	return { paths, tracks };
}
