import validRange from "semver/ranges/valid.js";
import { isCapability } from "./capabilities";
import {
	FORM_RESULT_SCHEMA,
	FORM_SCHEMA_V0,
	PLUGIN_DOCUMENT_SCHEMA,
	PLUGIN_EVENT_SCHEMA,
	PLUGIN_MANIFEST_SCHEMA,
	THEME_TOKENS_SCHEMA,
} from "./schema/schemas";
import { validate } from "./schema/validator";
import type {
	FormResultV0,
	FormSchemaV0,
	ParseIssue,
	ParseResult,
	PluginDocumentV0,
	PluginEventV0,
	PluginManifest,
	ThemeTokensV0,
} from "./types";

const fail = <T>(issues: ParseIssue[]): ParseResult<T> => ({
	ok: false,
	issues,
});
const relativePackagePath = /^(?![/\\])(?!.*(?:^|[/\\])\.\.(?:[/\\]|$)).+$/;

function validateFormSemantics(form: FormSchemaV0, path: string): ParseIssue[] {
	const issues: ParseIssue[] = [];
	const keys = new Set<string>();
	const fieldTypes = new Map<string, "string" | "number" | "boolean">();
	const groupIds = new Set<string>();
	const conditions: {
		field: string;
		equals: string | number | boolean;
		path: string;
	}[] = [];
	const visit = (
		fields: FormSchemaV0["fields"],
		fieldsPath: string,
		depth: number,
	) => {
		if (depth > 4) {
			issues.push({
				path: fieldsPath,
				message: "form groups exceed max depth 4",
			});
			return;
		}
		fields.forEach((field, index) => {
			const fieldPath = `${fieldsPath}/${index}`;
			if (field.visibleWhen)
				conditions.push({
					field: field.visibleWhen.field,
					equals: field.visibleWhen.equals,
					path: `${fieldPath}/visibleWhen/field`,
				});
			if (field.kind === "group") {
				if (groupIds.has(field.id))
					issues.push({
						path: `${fieldPath}/id`,
						message: "form group id must be unique",
					});
				groupIds.add(field.id);
				visit(field.fields, `${fieldPath}/fields`, depth + 1);
				return;
			}
			if (field.kind === "note") return;
			if (keys.has(field.key))
				issues.push({
					path: `${fieldPath}/key`,
					message: "form field key must be unique",
				});
			keys.add(field.key);
			fieldTypes.set(
				field.key,
				field.kind === "number"
					? "number"
					: field.kind === "boolean"
						? "boolean"
						: "string",
			);
			if (field.kind === "select" || field.kind === "radio") {
				const optionValues = new Set<string>();
				field.options.forEach((option, optionIndex) => {
					if (optionValues.has(option.value))
						issues.push({
							path: `${fieldPath}/options/${optionIndex}/value`,
							message: "option value must be unique",
						});
					optionValues.add(option.value);
				});
				if (
					field.default !== undefined &&
					!field.options.some((option) => option.value === field.default)
				)
					issues.push({
						path: `${fieldPath}/default`,
						message: "default must reference an option",
					});
				if (
					field.default !== undefined &&
					field.options.some(
						(option) => option.value === field.default && option.disabled,
					)
				)
					issues.push({
						path: `${fieldPath}/default`,
						message: "default must not reference a disabled option",
					});
			}
			if (field.kind === "number") {
				if (field.step !== undefined && field.step <= 0)
					issues.push({
						path: `${fieldPath}/step`,
						message: "step must be greater than zero",
					});
				if (
					field.min !== undefined &&
					field.max !== undefined &&
					field.min > field.max
				)
					issues.push({
						path: fieldPath,
						message: "min must not exceed max",
					});
				if (
					field.default !== undefined &&
					field.min !== undefined &&
					field.default < field.min
				)
					issues.push({
						path: `${fieldPath}/default`,
						message: "default is below min",
					});
				if (
					field.default !== undefined &&
					field.max !== undefined &&
					field.default > field.max
				)
					issues.push({
						path: `${fieldPath}/default`,
						message: "default is above max",
					});
			}
		});
	};
	visit(form.fields, `${path}/fields`, 0);
	const actionIds = new Set<string>();
	form.actions?.forEach((action, index) => {
		if (actionIds.has(action.id))
			issues.push({
				path: `${path}/actions/${index}/id`,
				message: "form action id must be unique",
			});
		actionIds.add(action.id);
	});
	for (const condition of conditions) {
		if (!keys.has(condition.field))
			issues.push({
				path: condition.path,
				message: "visibleWhen must reference a form field key",
			});
		else if (fieldTypes.get(condition.field) !== typeof condition.equals)
			issues.push({
				path: condition.path.replace(/\/field$/, "/equals"),
				message: "visibleWhen value type must match the referenced field",
			});
	}
	return issues;
}

export function parseManifestSchema(
	input: unknown,
): ParseResult<PluginManifest> {
	// Modes own the whole main viewport and are a trusted-host-only surface;
	// reject them with a targeted message before the generic schema pass turns
	// the attempt into an anonymous "additional property" issue.
	if (typeof input === "object" && input !== null) {
		const contributes = (input as { contributes?: unknown }).contributes;
		if (
			typeof contributes === "object" &&
			contributes !== null &&
			"modes" in contributes
		)
			return fail([
				{
					path: "$/contributes/modes",
					message:
						"mode (main page) contributions are reserved for trusted builtin scopes and cannot be declared by plugin manifests",
				},
			]);
	}
	const parsed = validate<PluginManifest>(PLUGIN_MANIFEST_SCHEMA, input);
	if (!parsed.ok) return parsed;
	const manifest = parsed.value;
	const issues: ParseIssue[] = [];
	const dependencyIds = new Set<string>();
	manifest.dependencies?.forEach((dependency, index) => {
		const path = `$/dependencies/${index}`;
		if (dependency.id === manifest.id)
			issues.push({ path: `${path}/id`, message: "must not depend on itself" });
		if (dependencyIds.has(dependency.id))
			issues.push({ path: `${path}/id`, message: "duplicate dependency id" });
		dependencyIds.add(dependency.id);
		if (!dependency.version.trim() || validRange(dependency.version) === null)
			issues.push({
				path: `${path}/version`,
				message: "must be a non-empty semver range",
			});
	});
	if (manifest.kind === "theme" && typeof manifest.scope === "object") {
		const target = manifest.scope.pluginId;
		if (!manifest.dependencies?.some((dependency) => dependency.id === target && !dependency.optional))
			issues.push({
				path: "$/scope/pluginId",
				message: "scoped themes must declare a required dependency on their target plugin",
			});
		if (target === manifest.id)
			issues.push({ path: "$/scope/pluginId", message: "scoped theme cannot target itself" });
	}
	const overrideDeclarations = new Set<string>();
	manifest.overrides?.forEach((override, index) => {
		const path = `$/overrides/${index}`;
		if (override.pluginId === manifest.id)
			issues.push({ path: `${path}/pluginId`, message: "override cannot target itself" });
		if (!manifest.dependencies?.some((dependency) => dependency.id === override.pluginId && !dependency.optional))
			issues.push({ path: `${path}/pluginId`, message: "override requires a required dependency on its target plugin" });
		const key = JSON.stringify([override.pluginId, override.kind, override.entry]);
		if (overrideDeclarations.has(key))
			issues.push({ path, message: "duplicate override declaration" });
		overrideDeclarations.add(key);
	});
	const resourceEntries = new Set(manifest.overrides?.map((override) => override.entry));
	if (manifest.kind === "function")
		manifest.contributes?.strings?.forEach((entry, index) => {
			if (resourceEntries.has(entry))
				issues.push({ path: `$/contributes/strings/${index}`, message: "string table entry is already declared as another package resource" });
			resourceEntries.add(entry);
		});
	const paths =
		manifest.kind === "function"
			? [{ value: manifest.entry, path: "$/entry" }]
			: [
				{ value: manifest.tokens, path: "$/tokens" },
				...(manifest.styles ?? []).map((value, index) => ({
					value,
					path: `$/styles/${index}`,
				})),
			];
	for (const item of paths) {
		if (!relativePackagePath.test(item.value))
			issues.push({
				path: item.path,
				message: "must be a package-relative path",
			});
	}
	if (manifest.kind === "function") {
		// trusted-js opened to third parties with the 2026-08-27 trust-model
		// recalibration (consent + provenance display instead of an MVP ban).
		// Its entry is the JS module the zip container carries under assets/.
		if (manifest.runtime === "trusted-js" && !/\.(m?js)$/.test(manifest.entry))
			issues.push({
				path: "/entry",
				message: "trusted-js entry must be a .js or .mjs module",
			});
		if (
			manifest.runtime === "builtin" &&
			!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(manifest.entry)
		)
			issues.push({
				path: "/entry",
				message: "builtin entry must be an internal identifier",
			});
		for (const part of manifest.contributes?.themeParts ?? []) {
			if (!part.startsWith(`${manifest.id}.`) || part.length === manifest.id.length + 1)
				issues.push({ path: "$/contributes/themeParts", message: "theme parts must use the pluginId. prefix and a non-empty name" });
		}
		const capabilitySet = new Set<string>();
		manifest.capabilities.forEach((capability, index) => {
			if (!isCapability(capability))
				issues.push({
					path: `$/capabilities/${index}`,
					message: "unknown capability",
				});
			if (capabilitySet.has(capability))
				issues.push({
					path: `$/capabilities/${index}`,
					message: "duplicate capability",
				});
			capabilitySet.add(capability);
		});
		if (manifest.capabilities.includes("network.http") && !manifest.capabilities.includes("storage.kv"))
			issues.push({ path: "$/capabilities", message: "network.http requires storage.kv (plugin IndexedDB)" });
		if (manifest.capabilities.includes("network.http") && (!manifest.networkDomains || manifest.networkDomains.length === 0))
			issues.push({ path: "$/networkDomains", message: "network.http requires declared networkDomains" });
		const prefix = `${manifest.id}.`;
		manifest.contributes?.commands?.forEach((command, index) => {
			if (!command.id.startsWith(prefix))
				issues.push({
					path: `$/contributes/commands/${index}/id`,
					message: `must start with ${prefix}`,
				});
		});
		manifest.contributes?.menus?.forEach((menu, index) => {
			if (!menu.command.startsWith(prefix))
				issues.push({
					path: `$/contributes/menus/${index}/command`,
					message: `must reference a command starting with ${prefix}`,
				});
		});
		manifest.contributes?.settings?.forEach((page, index) => {
			if (!page.id.startsWith(prefix))
				issues.push({
					path: `$/contributes/settings/${index}/id`,
					message: `must start with ${prefix}`,
				});
			issues.push(
				...validateFormSemantics(
					page.form,
					`$/contributes/settings/${index}/form`,
				),
			);
		});
		manifest.contributes?.titleBarActions?.forEach((action, index) => {
			if (!action.command.startsWith(prefix))
				issues.push({
					path: `$/contributes/titleBarActions/${index}/command`,
					message: `must reference a command starting with ${prefix}`,
				});
			if (action.id !== undefined && !action.id.startsWith(prefix))
				issues.push({
					path: `$/contributes/titleBarActions/${index}/id`,
					message: `must start with ${prefix}`,
				});
		});
		const formatIds = new Set<string>();
		manifest.contributes?.formats?.forEach((format, index) => {
			if (!format.id.startsWith(prefix))
				issues.push({
					path: `$/contributes/formats/${index}/id`,
					message: `must start with ${prefix}`,
				});
			if (formatIds.has(format.id))
				issues.push({
					path: `$/contributes/formats/${index}/id`,
					message: "format id must be unique",
				});
			formatIds.add(format.id);
			if (format.import !== true && format.export !== true)
				issues.push({
					path: `$/contributes/formats/${index}`,
					message: "format must enable import or export",
				});
		});
	}
	return issues.length === 0 ? parsed : fail(issues);
}

export function parsePluginDocument(
	input: unknown,
): ParseResult<PluginDocumentV0> {
	const parsed = validate<PluginDocumentV0>(PLUGIN_DOCUMENT_SCHEMA, input);
	if (!parsed.ok) return parsed;
	const issues: ParseIssue[] = [];
	const lineIds = new Set<string>();
	const wordIds = new Set<string>();
	parsed.value.lines.forEach((line, lineIndex) => {
		if (lineIds.has(line.id))
			issues.push({
				path: `$/lines/${lineIndex}/id`,
				message: "line id must be unique",
			});
		lineIds.add(line.id);
		if (line.endTime < line.startTime)
			issues.push({
				path: `$/lines/${lineIndex}/endTime`,
				message: "endTime must not precede startTime",
			});
		line.words.forEach((word, wordIndex) => {
			if (wordIds.has(word.id))
				issues.push({
					path: `$/lines/${lineIndex}/words/${wordIndex}/id`,
					message: "word id must be unique",
				});
			wordIds.add(word.id);
			if (word.endTime < word.startTime)
				issues.push({
					path: `$/lines/${lineIndex}/words/${wordIndex}/endTime`,
					message: "endTime must not precede startTime",
				});
		});
	});
	return issues.length === 0 ? parsed : fail(issues);
}

export function parseFormSchema(input: unknown): ParseResult<FormSchemaV0> {
	const parsed = validate<FormSchemaV0>(FORM_SCHEMA_V0, input);
	if (!parsed.ok) return parsed;
	const issues = validateFormSemantics(parsed.value, "");
	return issues.length === 0 ? parsed : fail(issues);
}

export const parseFormResult = (input: unknown): ParseResult<FormResultV0> =>
	validate<FormResultV0>(FORM_RESULT_SCHEMA, input);

export const parsePluginEvent = (input: unknown): ParseResult<PluginEventV0> =>
	validate<PluginEventV0>(PLUGIN_EVENT_SCHEMA, input);

export const parseThemeTokens = (input: unknown): ParseResult<ThemeTokensV0> =>
	validate<ThemeTokensV0>(THEME_TOKENS_SCHEMA, input);
