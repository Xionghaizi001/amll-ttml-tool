import { parseManifestSchema } from "./parsers";
import type {
	FunctionPluginManifest,
	ParseIssue,
	PluginError,
	PluginManifest,
	ThemePluginManifest,
} from "./types";

export type { FunctionPluginManifest, PluginManifest, ThemePluginManifest };

export type ManifestParseResult =
	| { ok: true; value: PluginManifest }
	| { ok: false; issues: ParseIssue[]; error: PluginError };

export const getNetworkDomainWarning = (
	manifest: PluginManifest,
	proxyDomains: readonly string[],
): string | undefined => {
	if (manifest.kind !== "function" || !manifest.capabilities.includes("network.http")) return;
	const allowed = new Set(proxyDomains.map((domain) => domain.toLowerCase()));
	const missing = (manifest.networkDomains ?? []).filter((domain) => !allowed.has(domain.toLowerCase()));
	return missing.length === 0
		? undefined
		: `web端可能无法访问网络：未在项目代理配置中找到 ${missing.join(", ")}，建议使用桌面端。`;
};

export function parseManifest(input: unknown): ManifestParseResult {
	const result = parseManifestSchema(input);
	if (result.ok) return result;
	return {
		...result,
		error: {
			code: "invalid-params",
			message: result.issues
				.map((issue) => `${issue.path || "/"}: ${issue.message}`)
				.join("; "),
		},
	};
}
