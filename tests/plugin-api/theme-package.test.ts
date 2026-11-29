import { describe, expect, it } from "vitest";
import { parseThemePackage } from "@amll-ttml-tool/plugin-api/theme-package";

const manifest = {
	id: "dev.amll.theme.midnight",
	name: "Midnight",
	version: "1.0.0",
	kind: "theme",
	themeApiVersion: 0,
	runtime: "none",
	appearance: "dark",
	tokens: "tokens.json",
	styles: ["theme.css"],
} as const;

const validPackage = {
	packageVersion: 0,
	manifest,
	tokens: { tokenVersion: 0, color: { accent: "#7c5cff" } },
	styles: {
		"theme.css": `[data-slot="ribbon-bar"] { background: url(asset:bg.png); }`,
	},
	assets: { "bg.png": { mime: "image/png", data: "aGVsbG8=" } },
};

describe("parseThemePackage", () => {
	it("accepts a complete theme package and strips CSS comments", () => {
		const result = parseThemePackage(validPackage);
		expect(result.ok, JSON.stringify(result)).toBe(true);
	});

	it("rejects function manifests", () => {
		const result = parseThemePackage({
			...validPackage,
			manifest: {
				id: "dev.amll.fn",
				name: "fn",
				version: "1.0.0",
				kind: "function",
				apiVersion: 0,
				runtime: "trusted-js",
				entry: "main.wasm",
				capabilities: ["lyrics.core"],
			},
			styles: undefined,
		});
		expect(result.ok).toBe(false);
	});

	it("rejects style files the manifest does not declare, and vice versa", () => {
		expect(parseThemePackage({ ...validPackage, styles: {} }).ok).toBe(false);
		expect(
			parseThemePackage({
				...validPackage,
				styles: {
					...validPackage.styles,
					"extra.css": `[data-slot="sidebar"] { color: red; }`,
				},
			}).ok,
		).toBe(false);
	});

	it("rejects CSS referencing assets the package does not carry", () => {
		const result = parseThemePackage({ ...validPackage, assets: undefined });
		expect(result.ok).toBe(false);
	});

	it("rejects unsafe tokens and out-of-scope CSS", () => {
		expect(
			parseThemePackage({
				...validPackage,
				tokens: { tokenVersion: 0, color: { accent: "url(https://x)" } },
			}).ok,
		).toBe(false);
		expect(
			parseThemePackage({
				...validPackage,
				styles: { "theme.css": "body { display: none; }" },
			}).ok,
		).toBe(false);
	});

	it("requires a dependency for plugin-scoped themes", () => {
		const scoped = {
			...validPackage,
			tokens: { tokenVersion: 0 },
			styles: { "theme.css": '[data-amll-plugin-scope="dev.example.editor"] [data-part="dev.example.editor.panel"] { color: red; }' },
			manifest: {
				...validPackage.manifest,
				scope: { pluginId: "dev.example.editor" },
			},
		};
		expect(parseThemePackage(scoped).ok).toBe(false);
		expect(
			parseThemePackage({
				...scoped,
				manifest: {
					...scoped.manifest,
					dependencies: [{ id: "dev.example.editor", version: "^1.0.0" }],
				},
			}).ok,
		).toBe(true);
	});

	it("rejects surface image tokens referencing assets the package lacks", () => {
		expect(
			parseThemePackage({
				...validPackage,
				tokens: {
					tokenVersion: 0,
					surfaces: {
						titleBar: { kind: "image", value: "asset:missing.png" },
					},
				},
			}).ok,
		).toBe(false);
		expect(
			parseThemePackage({
				...validPackage,
				tokens: {
					tokenVersion: 0,
					surfaces: {
						titleBar: { kind: "image", value: "asset:bg.png" },
					},
				},
			}).ok,
		).toBe(true);
	});

	it("rejects disallowed asset mime types and malformed base64", () => {
		expect(
			parseThemePackage({
				...validPackage,
				assets: {
					"bg.png": { mime: "text/html", data: "aGVsbG8=" },
				},
			}).ok,
		).toBe(false);
		expect(
			parseThemePackage({
				...validPackage,
				assets: {
					"bg.png": { mime: "image/png", data: "not base64!!" },
				},
			}).ok,
		).toBe(false);
	});

	it("enforces decoded size limits by MIME and allows 30 assets", () => {
		const mib = 1024 * 1024;
		const assets = {
			...Object.fromEntries(
				Array.from({ length: 28 }, (_, index) => [
					`image-${index}.png`,
					validPackage.assets["bg.png"],
				]),
			),
			"bg.png": { mime: "image/png", data: "A".repeat(4 * mib) },
			"font.woff2": {
				mime: "font/woff2",
				data: `${"A".repeat(Math.ceil((50 * mib) / 3) * 4 - 1)}=`,
			},
		};
		expect(parseThemePackage({ ...validPackage, assets }).ok).toBe(true);
		for (const name of ["bg.png", "font.woff2"] as const) {
			const { mime, data } = assets[name];
			const larger = name === "bg.png" ? `${data}AA==` : `${data.slice(0, -1)}A`;
			expect(
				parseThemePackage({
					...validPackage,
					assets: { ...assets, [name]: { mime, data: larger } },
				}),
			).toMatchObject({ ok: false, issues: [{ path: `/assets/${name}/data` }] });
		}
		expect(
			parseThemePackage({
				...validPackage,
				assets: { ...assets, "extra.png": validPackage.assets["bg.png"] },
			}),
		).toMatchObject({ ok: false, issues: [{ path: "/assets" }] });
	});

	it("validates assets named after inherited object properties", () => {
		expect(
			parseThemePackage({
				...validPackage,
				assets: { ...validPackage.assets, constructor: null },
			}),
		).toMatchObject({ ok: false, issues: [{ path: "/assets/constructor" }] });
	});
});
