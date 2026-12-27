import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import semver from "semver";

const { values, positionals } = parseArgs({
	options: {
		runtime: { type: "string" },
		version: { type: "string" },
		os: { type: "string" },
		arch: { type: "string" },
		providers: { type: "string", default: "cpu" },
		out: { type: "string" },
	},
	allowPositionals: true,
});
const { runtime, version, os, arch, out } = values;
const providers = values.providers.split(",");
const accelerators = {
	ort: ["cpu", "cuda", "directml", "coreml"],
	llama: ["cpu", "cuda", "vulkan"],
};
if (
	!Object.hasOwn(accelerators, runtime) ||
	!semver.valid(version) ||
	!/^[0-9]/.test(version) ||
	version.trim() !== version ||
	!["windows", "linux", "macos"].includes(os) ||
	!["x86_64", "aarch64"].includes(arch) ||
	!providers.includes("cpu") ||
	new Set(providers).size !== providers.length ||
	!providers.every((provider) => accelerators[runtime].includes(provider)) ||
	!out ||
	!positionals.length
) {
	throw new Error(
		"Usage: node scripts/pack-model-runtime.mjs --runtime ort|llama --version X.Y.Z --os windows|linux|macos --arch x86_64|aarch64 [--providers cpu,cuda] --out NEW_DIR ENTRY [LIB ...]",
	);
}

const libraries = {
	windows: /\.dll$/i,
	linux: /\.so(?:\.\d+)*$/,
	macos: /\.dylib$/,
};
const names = positionals.map((path) => basename(path));
const [entry, ...dependencies] = names;
const unique = new Set();
for (const [index, source] of positionals.entries()) {
	const name = names[index];
	const sidecar = runtime === "llama" && index === 0;
	const expected = os === "windows" ? "llama-server.exe" : "llama-server";
	const stat = await lstat(source);
	if (
		!stat.isFile() ||
		!stat.size ||
		!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) ||
		unique.has(name.toLowerCase()) ||
		(sidecar ? name !== expected : !libraries[os].test(name))
	) {
		throw new Error(`Invalid or duplicate runtime file: ${source}`);
	}
	unique.add(name.toLowerCase());
}

// Never reuse a directory containing an old signature or unlisted libraries.
await mkdir(out);
const files = Object.create(null);
let bytes = 0;
for (const [index, source] of positionals.entries()) {
	const name = names[index];
	const target = join(out, name);
	await copyFile(source, target);
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(target)) {
		hash.update(chunk);
		bytes += chunk.length;
	}
	files[name] = hash.digest("hex");
}
const manifest = {
	runtime,
	version,
	hostApi: "^1.0",
	os,
	arch,
	providers,
	entry,
	dependencies,
	files,
};
const path = join(out, "manifest.json");
await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Native payload: ${bytes} bytes. Unsigned manifest: ${path}`);
