import { parseManifestSchema } from "./parsers";
import { validatePackageResources } from "./overrides";
import {
	THEME_ASSET_NAME_PATTERN,
	THEME_PACKAGE_LIMITS,
	THEME_PACKAGE_SCHEMA,
} from "./schema/schemas";
import { validate } from "./schema/validator";
import { validateThemeCss } from "./theme-css";
import { validateThemeTokens } from "./theme-tokens";
import { THEME_PART_NAMES_V0 } from "./types";
import type {
	ParseIssue,
	ParseResult,
	ThemePackageV0,
	ThemeSurfaceBackgroundV0,
	ThemeTokenSurfacesV0,
} from "./types";

const prefixIssues = (issues: ParseIssue[], prefix: string): ParseIssue[] =>
	issues.map((issue) => ({ ...issue, path: `${prefix}${issue.path}` }));

/**
 * Full trust-boundary validation for a self-contained theme package:
 * structural schema, theme manifest, token safety, per-file CSS contract
 * (scoped selectors, no remote URLs) and asset naming. Returns the package
 * with comment-stripped CSS ready for host injection.
 */
export function parseThemePackage(
	input: unknown,
	options: { targetParts?: readonly string[] } = {},
): ParseResult<ThemePackageV0> {
	const parsed = validate<ThemePackageV0>(THEME_PACKAGE_SCHEMA, input);
	if (!parsed.ok) return parsed;
	const issues: ParseIssue[] = [];

	const manifest = parseManifestSchema(parsed.value.manifest);
	if (manifest.ok) issues.push(...validatePackageResources(manifest.value, parsed.value.resources));
	if (!manifest.ok) issues.push(...prefixIssues(manifest.issues, "/manifest"));
	else if (manifest.value.kind !== "theme")
		issues.push({
			path: "/manifest/kind",
			message: "theme packages must use a theme manifest",
		});

	const tokens = validateThemeTokens(parsed.value.tokens);
	if (!tokens.ok) issues.push(...prefixIssues(tokens.issues, "/tokens"));

	const scope = parsed.value.manifest.scope;
	const pluginId = typeof scope === "object" ? scope.pluginId : undefined;
	if (pluginId && tokens.ok) {
		for (const group of [tokens.value, tokens.value.light, tokens.value.dark]) {
			if (group?.color?.accent !== undefined || group?.surfaces !== undefined)
				issues.push({
					path: "/tokens",
					message: "scoped themes cannot set accent or surfaces",
				});
		}
	}
	const assets = parsed.value.assets ?? {};
	for (const [name, { mime, data }] of Object.entries(assets)) {
		if (name.length > 64 || !THEME_ASSET_NAME_PATTERN.test(name))
			issues.push({
				path: `/assets/${name}`,
				message: "invalid asset name",
			});
		const maxBytes = mime.startsWith("font/")
			? THEME_PACKAGE_LIMITS.maxFontBytes
			: THEME_PACKAGE_LIMITS.maxImageBytes;
		const padding = data.endsWith("==") ? 2 : Number(data.endsWith("="));
		const decodedBytes = Math.floor(((data.length - padding) * 3) / 4);
		if (decodedBytes > maxBytes)
			issues.push({
				path: `/assets/${name}/data`,
				message: `asset must be at most ${maxBytes} bytes`,
			});
	}
	const assetNames = Object.keys(assets);

	if (tokens.ok) {
		// Image surfaces reference package assets; a dangling reference would
		// silently render url("about:invalid") at apply time.
		const groups: [string, ThemeTokenSurfacesV0 | undefined][] = [
			["/tokens/surfaces", tokens.value.surfaces],
			["/tokens/light/surfaces", tokens.value.light?.surfaces],
			["/tokens/dark/surfaces", tokens.value.dark?.surfaces],
		];
		for (const [prefix, surfaces] of groups) {
			for (const [name, surface] of Object.entries<
				ThemeSurfaceBackgroundV0 | undefined
			>(surfaces ?? {})) {
				if (surface?.kind !== "image" || surface.value === undefined) continue;
				const assetRef = surface.value.slice("asset:".length);
				if (!assetNames.includes(assetRef))
					issues.push({
						path: `${prefix}/${name}/value`,
						message: `unknown theme asset "${assetRef}"`,
					});
			}
		}
	}

	const styles = parsed.value.styles ?? {};
	const declaredStyles =
		manifest.ok && manifest.value.kind === "theme"
			? (manifest.value.styles ?? [])
			: [];
	if (manifest.ok && manifest.value.kind === "theme") {
		for (const path of declaredStyles) {
			if (!(path in styles))
				issues.push({
					path: `/styles/${path}`,
					message: "manifest declares a style file the package does not carry",
				});
		}
		for (const path of Object.keys(styles)) {
			if (!declaredStyles.includes(path))
				issues.push({
					path: `/styles/${path}`,
					message: "package carries a style file the manifest does not declare",
				});
		}
	}
	const validatedStyles: Record<string, string> = {};
	for (const [path, css] of Object.entries(styles)) {
		const result = validateThemeCss(css, {
			assetNames,
			pluginId,
			deferTargetParts: options.targetParts === undefined,
			parts: [...THEME_PART_NAMES_V0, ...(options.targetParts ?? [])],
		});
		if (!result.ok)
			issues.push(...prefixIssues(result.issues, `/styles/${path}`));
		else validatedStyles[path] = result.value;
	}

	if (issues.length > 0) return { ok: false, issues };
	return {
		ok: true,
		value: {
			...parsed.value,
			styles: parsed.value.styles === undefined ? undefined : validatedStyles,
		},
	};
}
