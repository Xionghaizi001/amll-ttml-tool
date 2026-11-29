import { unzipSync } from "fflate";
import { parseManifest, THEME_PACKAGE_LIMITS } from "@amll-ttml-tool/plugin-api";
import { bytesToBase64 } from "../../platform/resources/base64";

/** Unpack bounded ZIP/JSON containers; callers must validate package semantics. */

export const PLUGIN_CONTAINER_LIMITS = {
	/** Raw container input bytes, including base64 overhead for JSON themes. */
	maxContainerBytes: 96 * 1024 * 1024,
	maxTrustedJsContainerBytes: 48 * 1024 * 1024,
	/** Sum of declared uncompressed sizes across all zip entries. */
	maxTotalUnpackedBytes: THEME_PACKAGE_LIMITS.maxUnpackedBytes,
	/** One zip entry's declared uncompressed size. */
	maxEntryBytes: 33 * 1024 * 1024,
	/** The root manifest.json descriptor. */
	maxManifestBytes: 4 * 1024 * 1024,
	maxEntries: 64,
} as const;

export type PluginContainerKind = "theme" | "trusted-js";

export type PluginContainerResult =
	| { ok: true; kind: PluginContainerKind; pkg: unknown }
	| { ok: false; message: string };

const failed = (message: string): PluginContainerResult => ({
	ok: false,
	message,
});

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

/**
 * Container format is decided by magic bytes (PK\x03\x04 vs a leading `{`),
 * never by file extension or user choice.
 */
export const detectPluginContainerFormat = (
	bytes: Uint8Array,
): "zip" | "json" | "unknown" => {
	if (
		bytes.length >= ZIP_MAGIC.length &&
		ZIP_MAGIC.every((byte, index) => bytes[index] === byte)
	)
		return "zip";
	for (const byte of bytes) {
		// Skip UTF-8 BOM and ASCII whitespace before the first JSON character.
		if (
			byte === 0xef ||
			byte === 0xbb ||
			byte === 0xbf ||
			byte === 0x20 ||
			byte === 0x09 ||
			byte === 0x0a ||
			byte === 0x0d
		)
			continue;
		return byte === 0x7b ? "json" : "unknown";
	}
	return "unknown";
};

class ContainerEntryError extends Error {}

const isDirectoryMarker = (name: string): boolean => name.endsWith("/");

const validateEntryName = (name: string): void => {
	if (name.length === 0)
		throw new ContainerEntryError("zip contains an entry with an empty name");
	if (name.includes("\\"))
		throw new ContainerEntryError(
			`zip entry "${name}" uses backslash separators`,
		);
	if (name.startsWith("/"))
		throw new ContainerEntryError(`zip entry "${name}" is an absolute path`);
	const segments = name.split("/");
	if (segments.some((segment) => segment === "." || segment === ".."))
		throw new ContainerEntryError(`zip entry "${name}" contains dot segments`);
	if (!isDirectoryMarker(name) && segments.some((segment) => segment === ""))
		throw new ContainerEntryError(`zip entry "${name}" has empty segments`);
};

interface ManifestDescriptor {
	kind: "function" | "theme";
	descriptor: Record<string, unknown>;
	manifest: Record<string, unknown>;
}

const readDescriptor = (bytes: Uint8Array): ManifestDescriptor => {
	if (bytes.length > PLUGIN_CONTAINER_LIMITS.maxManifestBytes)
		throw new ContainerEntryError("manifest.json exceeds the size limit");
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		throw new ContainerEntryError("manifest.json is not valid JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw new ContainerEntryError("manifest.json must be a JSON object");
	const descriptor = parsed as Record<string, unknown>;
	const manifest = descriptor.manifest;
	if (
		typeof manifest !== "object" ||
		manifest === null ||
		Array.isArray(manifest)
	)
		throw new ContainerEntryError("manifest.json is missing a manifest object");
	const kind = (manifest as Record<string, unknown>).kind;
	if (kind !== "function" && kind !== "theme")
		throw new ContainerEntryError(
			`manifest kind must be "function" or "theme", got ${JSON.stringify(kind)}`,
		);
	return {
		kind,
		descriptor,
		manifest: manifest as Record<string, unknown>,
	};
};

const assembleTrustedJsPackage = (
	{ descriptor, manifest }: ManifestDescriptor,
	files: Map<string, Uint8Array>,
): PluginContainerResult => {
	const entry = manifest.entry;
	if (typeof entry !== "string" || entry.length === 0)
		return failed("trusted-js manifest is missing an entry file name");
	const assetPath = `assets/${entry}`;
	const source = files.get(assetPath);
	if (source === undefined)
		return failed(`zip is missing the trusted-js entry ${assetPath}`);
	const extras = [...files.keys()].filter(
		(name) => name !== "manifest.json" && name !== assetPath && !Object.keys(descriptor.resources ?? {}).some((entry) => name === `resources/${entry}`),
	);
	if (extras.length > 0)
		return failed(
			`zip contains entries outside the fixed layout: ${extras.join(", ")}`,
		);
	try {
		const code = new TextDecoder("utf-8", { fatal: true }).decode(source);
		return {
			ok: true,
			kind: "trusted-js",
			pkg: { ...descriptor, manifest, code },
		};
	} catch {
		return failed("trusted-js entry is not valid UTF-8");
	}
};

const assembleThemePackage = (
	{ descriptor, manifest }: ManifestDescriptor,
	files: Map<string, Uint8Array>,
): PluginContainerResult => {
	const declaredAssets = descriptor.assets;
	const assetNames: string[] = [];
	const mergedAssets: Record<string, unknown> = {};
	if (declaredAssets !== undefined) {
		if (
			typeof declaredAssets !== "object" ||
			declaredAssets === null ||
			Array.isArray(declaredAssets)
		)
			return failed("theme descriptor assets must be an object");
		for (const [name, value] of Object.entries(declaredAssets)) {
			assetNames.push(name);
			const bytes = files.get(`assets/${name}`);
			if (bytes === undefined)
				return failed(`zip is missing the theme asset assets/${name}`);
			mergedAssets[name] = {
				...(typeof value === "object" && value !== null ? value : {}),
				data: bytesToBase64(bytes),
			};
		}
	}
	const expected = new Set([
		"manifest.json",
		...Object.keys(descriptor.resources ?? {}).map((entry) => `resources/${entry}`),
		...assetNames.map((name) => `assets/${name}`),
	]);
	const extras = [...files.keys()].filter((name) => !expected.has(name));
	if (extras.length > 0)
		return failed(
			`zip contains entries outside the fixed layout: ${extras.join(", ")}`,
		);
	return {
		ok: true,
		kind: "theme",
		pkg: {
			...descriptor,
			manifest,
			...(assetNames.length > 0 ? { assets: mergedAssets } : {}),
		},
	};
};

const unpackZipContainer = (bytes: Uint8Array): PluginContainerResult => {
	const seen = new Set<string>();
	let totalBytes = 0;
	let entryCount = 0;
	let files: Record<string, Uint8Array>;
	let descriptor: ManifestDescriptor;
	try {
		let hasManifest = false;
		const manifestFiles = unzipSync(bytes, {
			filter: ({ name, originalSize }) => {
				if (name !== "manifest.json") return false;
				if (hasManifest)
					throw new ContainerEntryError(`zip contains duplicate entry "${name}"`);
				if (originalSize > PLUGIN_CONTAINER_LIMITS.maxManifestBytes)
					throw new ContainerEntryError("manifest.json exceeds the size limit");
				hasManifest = true;
				return true;
			},
		});
		if (manifestFiles["manifest.json"] === undefined)
			return failed("zip is missing manifest.json at the archive root");
		descriptor = readDescriptor(manifestFiles["manifest.json"]);
		if (
			descriptor.kind === "function" &&
			bytes.length > PLUGIN_CONTAINER_LIMITS.maxTrustedJsContainerBytes
		)
			return failed("plugin artifact exceeds the container size limit");
		files = unzipSync(bytes, {
			filter: (file) => {
				validateEntryName(file.name);
				if (seen.has(file.name))
					throw new ContainerEntryError(
						`zip contains duplicate entry "${file.name}"`,
					);
				seen.add(file.name);
				if (isDirectoryMarker(file.name)) return false;
				entryCount += 1;
				if (entryCount > PLUGIN_CONTAINER_LIMITS.maxEntries)
					throw new ContainerEntryError("zip contains too many entries");
				const maxEntryBytes =
					descriptor.kind === "theme" && file.name.startsWith("assets/")
						? THEME_PACKAGE_LIMITS.maxFontBytes
						: PLUGIN_CONTAINER_LIMITS.maxEntryBytes;
				if (file.originalSize > maxEntryBytes)
					throw new ContainerEntryError(
						`zip entry "${file.name}" exceeds the size limit`,
					);
				totalBytes += file.originalSize;
				if (totalBytes > PLUGIN_CONTAINER_LIMITS.maxTotalUnpackedBytes)
					throw new ContainerEntryError(
						"zip expands beyond the total size limit",
					);
				return file.name !== "manifest.json";
			},
		});
	} catch (error) {
		if (error instanceof ContainerEntryError) return failed(error.message);
		return failed("zip archive is corrupt or unsupported");
	}
	const fileMap = new Map(Object.entries(files));
	try {
		const manifest = parseManifest(descriptor.manifest);
		if (!manifest.ok) return failed(manifest.error.message);
		if (descriptor.descriptor.resources !== undefined)
			return failed("ZIP resources must be separate files, not inline descriptor resources");
		const resources: Record<string, unknown> = {};
		const entries = [
			...(manifest.value.overrides ?? []).map((override) => override.entry),
			...(manifest.value.kind === "function" ? (manifest.value.contributes?.strings ?? []) : []),
		];
		for (const entry of entries) {
			const path = `resources/${entry}`;
			const bytes = fileMap.get(path);
			if (!bytes) return failed(`zip is missing package resource ${path}`);
			try {
				resources[entry] = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
			} catch {
				return failed(`package resource ${path} must be valid UTF-8 JSON`);
			}
		}
		if (Object.keys(resources).length) descriptor.descriptor.resources = resources;
	} catch (error) {
		if (error instanceof ContainerEntryError) return failed(error.message);
		throw error;
	}
	if (
		descriptor.kind === "function" &&
		descriptor.manifest.runtime === "trusted-js"
	)
		return assembleTrustedJsPackage(descriptor, fileMap);
	return descriptor.kind === "theme"
		? assembleThemePackage(descriptor, fileMap)
		: failed("function packages must use the trusted-js runtime");
};

const unpackJsonContainer = (bytes: Uint8Array): PluginContainerResult => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return failed("package file is not valid JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		return failed("package JSON must be an object");
	const manifest = (parsed as Record<string, unknown>).manifest;
	const kind =
		typeof manifest === "object" &&
		manifest !== null &&
		!Array.isArray(manifest)
			? (manifest as Record<string, unknown>).kind
			: undefined;
	if (kind !== "function" && kind !== "theme")
		return failed(
			`manifest kind must be "function" or "theme", got ${JSON.stringify(kind)}`,
		);
	if (
		kind === "function" &&
		bytes.length > PLUGIN_CONTAINER_LIMITS.maxTrustedJsContainerBytes
	)
		return failed("plugin artifact exceeds the container size limit");
	const runtime = (manifest as Record<string, unknown>).runtime;
	if (kind === "function" && runtime !== "trusted-js")
		return failed("function packages must use the trusted-js runtime");
	return {
		ok: true,
		kind: kind === "function" ? "trusted-js" : "theme",
		pkg: parsed,
	};
};

/**
 * Peels a plugin artifact container (zip or JSON, decided by magic bytes)
 * into the package object expected by the semantic parse gates. Never
 * validates package semantics — callers must still run the result through
 * parseTrustedJsPackage / parseThemePackage.
 */
export const unpackPluginContainer = (
	bytes: Uint8Array,
): PluginContainerResult => {
	if (bytes.length > PLUGIN_CONTAINER_LIMITS.maxContainerBytes)
		return failed("plugin artifact exceeds the container size limit");
	const format = detectPluginContainerFormat(bytes);
	if (format === "zip") return unpackZipContainer(bytes);
	if (format === "json") return unpackJsonContainer(bytes);
	return failed("unrecognized plugin artifact format (expected zip or JSON)");
};
