import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../lib/", import.meta.url));
const visit = async (directory) => {
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) await visit(path);
		else if (/\.(js|ts)$/.test(entry.name)) {
			let source = await readFile(path, "utf8");
			source = source.replace(/((?:from\s*|import\s*)["'])(\.{1,2}\/[^"']+)(["'])/g,
                (_all, before, specifier, after) => before + (specifier.endsWith('.js') ? specifier : specifier + '.js') + after);
			await writeFile(path, source);
		}
	}
};
await visit(root);
