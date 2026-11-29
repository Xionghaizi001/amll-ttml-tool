import { ALL_CAPABILITIES } from "../capabilities";
import { FILE_EXTENSION_PATTERN, MAX_FILE_EXTENSIONS } from "../file-extensions";
import {
	ACTION_FLUENT_ICON_NAMES_V0,
	DEPENDENCIES_PER_PLUGIN_LIMIT_V0,
	FORMATS_PER_PLUGIN_LIMIT_V0,
	PLUGIN_API_VERSION,
	THEME_API_VERSION,
	THEME_COLOR_TOKEN_NAMES_V0,
	THEME_LYRICS_TOKEN_NAMES_V0,
	THEME_SPECTROGRAM_TOKEN_NAMES_V0,
	THEME_SURFACE_NAMES_V0,
	THEME_TOKEN_VERSION,
	TITLEBAR_ACTIONS_PER_PLUGIN_LIMIT_V0,
} from "../types";
import type { JsonSchema } from "./validator";

const id = { type: "string", minLength: 1, maxLength: 256 };
const time = { type: "number", minimum: 0 };
const fileExtensions = {
	type: "array",
	minItems: 1,
	maxItems: MAX_FILE_EXTENSIONS,
	items: { type: "string", pattern: FILE_EXTENSION_PATTERN.source },
} satisfies JsonSchema;
const localizedText = {
	oneOf: [
		{ type: "string", minLength: 1, maxLength: 2048 },
		{
			type: "object",
			required: ["default"],
			properties: {
				default: { type: "string", minLength: 1, maxLength: 2048 },
			},
			additionalProperties: { type: "string", maxLength: 2048 },
			maxProperties: 16,
		},
	],
};
const option = {
	type: "object",
	required: ["value", "label"],
	properties: {
		value: id,
		label: localizedText,
		disabled: { type: "boolean" },
	},
	additionalProperties: false,
};
const formValue = {
	anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
};
const condition = {
	type: "object",
	required: ["field", "equals"],
	properties: {
		field: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_]*$" },
		equals: formValue,
	},
	additionalProperties: false,
};
const icon = {
	type: "object",
	required: ["source", "name"],
	properties: {
		source: { const: "@fluentui/react-icons" },
		name: { enum: [...ACTION_FLUENT_ICON_NAMES_V0] },
	},
	additionalProperties: false,
};
const formAction = {
	type: "object",
	required: ["id", "label"],
	properties: {
		id: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_]*$" },
		label: localizedText,
		role: { enum: ["submit", "cancel"] },
		tone: { enum: ["primary", "danger", "neutral"] },
	},
	additionalProperties: false,
};
const keyedFieldProperties = {
	key: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_]*$" },
	label: localizedText,
};
const presentationProperties = {
	visibleWhen: { $ref: "#/$defs/condition" },
	labelPlacement: { enum: ["top", "hidden"] },
	controlSize: { enum: ["small", "medium"] },
};

export const FORM_SCHEMA_V0 = {
	$defs: {
		localizedText,
		condition,
		field: {
			oneOf: [
				{
					type: "object",
					required: ["kind", "key", "label"],
					properties: {
						kind: { const: "text" },
						...keyedFieldProperties,
						default: { type: "string", maxLength: 4096 },
						placeholder: { type: "string", maxLength: 256 },
						required: { type: "boolean" },
						maxLength: { type: "integer", minimum: 1, maximum: 65536 },
						multiline: { type: "boolean" },
						...presentationProperties,
					},
					additionalProperties: false,
				},
				{
					type: "object",
					required: ["kind", "key", "label"],
					properties: {
						kind: { const: "number" },
						...keyedFieldProperties,
						default: { type: "number" },
						min: { type: "number" },
						max: { type: "number" },
						step: { type: "number", minimum: 0 },
						required: { type: "boolean" },
						...presentationProperties,
					},
					additionalProperties: false,
				},
				{
					type: "object",
					required: ["kind", "key", "label"],
					properties: {
						kind: { const: "boolean" },
						...keyedFieldProperties,
						default: { type: "boolean" },
						...presentationProperties,
					},
					additionalProperties: false,
				},
				{
					type: "object",
					required: ["kind", "key", "label", "options"],
					properties: {
						kind: { enum: ["select", "radio"] },
						...keyedFieldProperties,
						options: {
							type: "array",
							minItems: 1,
							maxItems: 200,
							items: option,
						},
						default: { type: "string" },
						orientation: { enum: ["vertical", "horizontal"] },
						...presentationProperties,
					},
					additionalProperties: false,
				},
				{
					type: "object",
					required: ["kind", "text"],
					properties: {
						kind: { const: "note" },
						text: localizedText,
						tone: { enum: ["default", "muted"] },
						visibleWhen: { $ref: "#/$defs/condition" },
					},
					additionalProperties: false,
				},
				{
					type: "object",
					required: ["kind", "id", "fields"],
					properties: {
						kind: { const: "group" },
						id: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_]*$" },
						label: localizedText,
						visibleWhen: { $ref: "#/$defs/condition" },
						fields: {
							type: "array",
							minItems: 1,
							maxItems: 64,
							items: { $ref: "#/$defs/field" },
						},
					},
					additionalProperties: false,
				},
			],
		},
	},
	type: "object",
	required: ["title", "fields"],
	properties: {
		title: { $ref: "#/$defs/localizedText" },
		description: { $ref: "#/$defs/localizedText" },
		fields: { type: "array", maxItems: 64, items: { $ref: "#/$defs/field" } },
		size: { enum: ["small", "medium", "large"] },
		submitLabel: { $ref: "#/$defs/localizedText" },
		cancelLabel: { $ref: "#/$defs/localizedText" },
		actions: { type: "array", minItems: 1, maxItems: 4, items: formAction },
	},
	additionalProperties: false,
} satisfies JsonSchema;

const commandContribution = {
	type: "object",
	required: ["id", "title"],
	properties: {
		id,
		title: localizedText,
		category: localizedText,
		enablement: { type: "string", minLength: 1 },
		defaultKeys: { type: "array", items: id },
	},
	additionalProperties: false,
};
const menuLocations = [
	"menu.file",
	"menu.edit",
	"menu.tool",
	"menu.help",
	"toolbar.edit",
	"toolbar.sync",
	"context.lyricLine",
	"context.lyricWord",
	"sidebar.panel",
];
const menuContribution = {
	type: "object",
	required: ["command", "menu"],
	properties: {
		command: id,
		menu: { enum: menuLocations },
		group: { type: "string" },
		order: { type: "number" },
		when: { type: "string", minLength: 1 },
	},
	additionalProperties: false,
};
const settingsContribution = {
	type: "object",
	required: ["id", "title", "form"],
	properties: { id, title: localizedText, form: FORM_SCHEMA_V0 },
	additionalProperties: false,
};
const titleBarActionContribution = {
	type: "object",
	required: ["command", "icon", "tooltip"],
	properties: {
		id,
		command: id,
		icon,
		tooltip: localizedText,
		order: { type: "number" },
		when: { type: "string", minLength: 1 },
	},
	additionalProperties: false,
};
const formatContribution = {
	type: "object",
	required: ["id", "title", "extensions"],
	properties: {
		id,
		title: localizedText,
		extensions: {
			type: "array",
			minItems: 1,
			maxItems: 8,
			items: { type: "string", pattern: "^[a-z0-9]{1,16}$" },
		},
		import: { type: "boolean" },
		export: { type: "boolean" },
	},
	additionalProperties: false,
};
const pluginId = {
	type: "string",
	pattern: "^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$",
};

export const OVERRIDE_ENTRY_PATTERN_V0 = "^(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*/)*[a-zA-Z0-9_-][a-zA-Z0-9._-]*\\.json$";
export const LOCALIZATION_OVERRIDE_SCHEMA = {
	type: "object", maxProperties: 512, additionalProperties: localizedText,
} satisfies JsonSchema;
export const ICONS_OVERRIDE_SCHEMA = {
	type: "object", maxProperties: 512, additionalProperties: icon,
} satisfies JsonSchema;
export const STRING_TABLE_SCHEMA = {
	type: "object", maxProperties: 512,
	additionalProperties: {
		oneOf: [
			{ type: "string", minLength: 1, maxLength: 2048 },
			{ type: "object", maxProperties: 16, additionalProperties: { type: "string", minLength: 1, maxLength: 2048 } },
		],
	},
} satisfies JsonSchema;
const packageResources = {
	type: "object", maxProperties: 48, additionalProperties: { type: "object" },
};

const baseManifestProperties = {
	id: pluginId,
	overrides: {
		type: "array", maxItems: 32,
		items: {
			type: "object", required: ["pluginId", "kind", "entry"],
			properties: {
				pluginId,
				kind: { enum: ["localization", "icons"] },
				entry: { type: "string", maxLength: 256, pattern: OVERRIDE_ENTRY_PATTERN_V0 },
			},
			additionalProperties: false,
		},
	},
	dependencyFailureMode: { enum: ["block", "partial"] },
	dependencies: {
		type: "array",
		maxItems: DEPENDENCIES_PER_PLUGIN_LIMIT_V0,
		items: {
			type: "object",
			required: ["id", "version"],
			properties: {
				id: pluginId,
				version: { type: "string", minLength: 1, maxLength: 256 },
				optional: { type: "boolean" },
			},
			additionalProperties: false,
		},
	},
	name: { type: "string", minLength: 1, maxLength: 128 },
	version: {
		type: "string",
		pattern:
			"^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?(\\+[0-9A-Za-z.-]+)?$",
	},
	icon: { type: "string", maxLength: 65536, pattern: "^data:image/png;base64,[A-Za-z0-9+/]+={0,2}$" },
	description: { type: "string", maxLength: 4096 },
	author: { type: "string", maxLength: 256 },
	homepage: { type: "string", pattern: "^https://" },
	license: { type: "string", maxLength: 128 },
	extensions: { type: "object" },
};

export const PLUGIN_MANIFEST_SCHEMA = {
	oneOf: [
		{
			type: "object",
			required: [
				"id",
				"name",
				"version",
				"kind",
				"apiVersion",
				"runtime",
				"entry",
				"capabilities",
			],
			properties: {
				...baseManifestProperties,
				kind: { const: "function" },
				apiVersion: { const: PLUGIN_API_VERSION },
				runtime: { enum: ["builtin", "trusted-js"] },
				entry: { type: "string", minLength: 1 },
				capabilities: {
					type: "array",
					items: {
						anyOf: [
							{ enum: ALL_CAPABILITIES },
							{
								type: "string",
								pattern:
									"^extensions\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+\\.[a-z][a-z0-9-]*$",
							},
						],
					},
				},
				networkDomains: {
					type: "array",
					maxItems: 32,
					items: { type: "string", pattern: "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$" },
				},
				fileExtensions,
				contributes: {
					type: "object",
					properties: {
						themeParts: { type: "array", maxItems: 32, items: { type: "string", maxLength: 192, pattern: "^[a-z0-9][a-z0-9.-]*$" } },
						commands: { type: "array", items: commandContribution },
						menus: { type: "array", items: menuContribution },
						settings: { type: "array", items: settingsContribution },
						titleBarActions: {
							type: "array",
							maxItems: TITLEBAR_ACTIONS_PER_PLUGIN_LIMIT_V0,
							items: titleBarActionContribution,
						},
						formats: {
							type: "array",
							maxItems: FORMATS_PER_PLUGIN_LIMIT_V0,
							items: formatContribution,
						},
						strings: {
							type: "array",
							maxItems: 16,
							items: { type: "string", maxLength: 256, pattern: OVERRIDE_ENTRY_PATTERN_V0 },
						},
					},
					additionalProperties: false,
				},
				activationEvents: {
					type: "array",
					items: {
						type: "string",
						pattern: "^(onStartup|onDocumentChanged|onCommand:.+)$",
					},
				},
			},
			additionalProperties: false,
		},
		{
			type: "object",
			required: [
				"id",
				"name",
				"version",
				"kind",
				"themeApiVersion",
				"runtime",
				"appearance",
				"tokens",
			],
			properties: {
				...baseManifestProperties,
				kind: { const: "theme" },
				themeApiVersion: { const: THEME_API_VERSION },
				runtime: { const: "none" },
				appearance: { enum: ["light", "dark", "both"] },
				tokens: { type: "string", minLength: 1 },
				styles: {
					type: "array",
					items: { type: "string", minLength: 1 },
				},
				scope: {
					anyOf: [
						{ enum: ["global"] },
						{
							type: "object",
							required: ["pluginId"],
							properties: { pluginId },
							additionalProperties: false,
						},
					],
				},
			},
			additionalProperties: false,
		},
	],
} satisfies JsonSchema;

const timedText = {
	type: "object",
	required: ["text", "startTime", "endTime"],
	properties: { text: { type: "string" }, startTime: time, endTime: time },
	additionalProperties: false,
} satisfies JsonSchema;
const language = { type: "string", minLength: 1 } as const;
const lyricTrack = (value: JsonSchema): JsonSchema => ({
	type: "object",
	required: ["alternatives"],
	properties: {
		activeLanguage: language,
		alternatives: {
			type: "array",
			items: {
				type: "object",
				required: ["language", "value"],
				properties: { language, value },
				additionalProperties: false,
			},
		},
	},
	additionalProperties: false,
});
const localizedLyrics = {
	type: "object",
	properties: {
		translation: lyricTrack({ type: "string" }),
		romanization: lyricTrack({ type: "string" }),
		wordRomanization: lyricTrack({ type: "array", items: timedText }),
	},
	additionalProperties: false,
} satisfies JsonSchema;

const documentDefs = {
	ruby: timedText,
	word: {
		type: "object",
		required: ["id", "text", "startTime", "endTime", "emptyBeat", "romanText"],
		properties: {
			id,
			text: { type: "string" },
			startTime: time,
			endTime: time,
			emptyBeat: { type: "number" },
			romanText: { type: "string" },
			romanWarning: { type: "boolean" },
			ruby: { type: "array", items: { $ref: "#/$defs/ruby" } },
		},
		additionalProperties: false,
	},
	line: {
		type: "object",
		required: [
			"id",
			"words",
			"translation",
			"romanization",
			"isBackground",
			"isDuet",
			"startTime",
			"endTime",
			"ignoreSync",
		],
		properties: {
			id,
			words: { type: "array", items: { $ref: "#/$defs/word" } },
			translation: { type: "string" },
			romanization: { type: "string" },
			isBackground: { type: "boolean" },
			isDuet: { type: "boolean" },
			startTime: time,
			endTime: time,
			ignoreSync: { type: "boolean" },
			localized: localizedLyrics,
		},
		additionalProperties: false,
	},
	metadata: {
		type: "object",
		required: ["key", "values"],
		properties: {
			key: { type: "string", minLength: 1 },
			values: { type: "array", items: { type: "string" } },
		},
		additionalProperties: false,
	},
};

export const PLUGIN_DOCUMENT_SCHEMA = {
	$defs: {
		...documentDefs,
		jsonValue: {
			oneOf: [
				{ type: "null" },
				{ type: "boolean" },
				{ type: "number" },
				{ type: "string" },
				{ type: "array", items: { $ref: "#/$defs/jsonValue" } },
				{
					type: "object",
					additionalProperties: { $ref: "#/$defs/jsonValue" },
				},
			],
		},
	},
	type: "object",
	required: ["revision", "lines", "metadata"],
	properties: {
		revision: { type: "integer", minimum: 0 },
		lines: { type: "array", items: { $ref: "#/$defs/line" } },
		metadata: { type: "array", items: { $ref: "#/$defs/metadata" } },
		extensions: {
			type: "object",
			additionalProperties: { $ref: "#/$defs/jsonValue" },
		},
	},
	additionalProperties: false,
} satisfies JsonSchema;

const linePatchProperties = {
	translation: { type: "string" },
	romanization: { type: "string" },
	isBackground: { type: "boolean" },
	isDuet: { type: "boolean" },
	startTime: time,
	endTime: time,
	ignoreSync: { type: "boolean" },
	localized: localizedLyrics,
};
const wordPatchProperties = {
	text: { type: "string" },
	startTime: time,
	endTime: time,
	emptyBeat: { type: "number" },
	romanText: { type: "string" },
	romanWarning: { type: "boolean" },
	ruby: { type: "array", items: documentDefs.ruby },
};
const newWordSchema = {
	type: "object",
	required: ["text", "startTime", "endTime", "emptyBeat", "romanText"],
	properties: wordPatchProperties,
	additionalProperties: false,
};
const newLineSchema = {
	type: "object",
	required: [
		"words",
		"translation",
		"romanization",
		"isBackground",
		"isDuet",
		"startTime",
		"endTime",
		"ignoreSync",
	],
	properties: {
		...linePatchProperties,
		words: { type: "array", items: newWordSchema },
	},
	additionalProperties: false,
};
const opSchema = (
	op: string,
	required: string[],
	properties: Record<string, unknown>,
) => ({
	type: "object",
	required: ["op", ...required],
	properties: { op: { const: op }, ...properties },
	additionalProperties: false,
});

export const LYRICS_APPLY_EDIT_SCHEMA = {
	type: "object",
	required: ["expectedRevision", "label", "ops"],
	properties: {
		expectedRevision: { type: "integer", minimum: -1 },
		label: { type: "string", minLength: 1, maxLength: 256 },
		ops: {
			type: "array",
			maxItems: 10000,
			items: {
				oneOf: [
					opSchema("updateLine", ["lineId", "patch"], {
						lineId: id,
						patch: {
							type: "object",
							properties: linePatchProperties,
							additionalProperties: false,
						},
					}),
					opSchema("updateWord", ["wordId", "patch"], {
						wordId: id,
						patch: {
							type: "object",
							properties: {
								...wordPatchProperties,
								ruby: { ...wordPatchProperties.ruby, nullable: true },
							},
							additionalProperties: false,
						},
					}),
					opSchema("insertLine", ["afterLineId", "line"], {
						afterLineId: { ...id, nullable: true },
						line: newLineSchema,
					}),
					opSchema("removeLine", ["lineId"], { lineId: id }),
					opSchema("moveLine", ["lineId", "afterLineId"], {
						lineId: id,
						afterLineId: { ...id, nullable: true },
					}),
					opSchema("insertWord", ["lineId", "afterWordId", "word"], {
						lineId: id,
						afterWordId: { ...id, nullable: true },
						word: newWordSchema,
					}),
					opSchema("removeWord", ["wordId"], { wordId: id }),
					opSchema("setMetadata", ["entries"], {
						entries: { type: "array", items: documentDefs.metadata },
					}),
					opSchema("replaceDocument", ["lines", "metadata"], {
						lines: { type: "array", items: newLineSchema },
						metadata: { type: "array", items: documentDefs.metadata },
					}),
				],
			},
		},
	},
	additionalProperties: false,
} satisfies JsonSchema;

export const NOTIFY_PARAMS_SCHEMA = {
	$defs: { jsonValue: PLUGIN_DOCUMENT_SCHEMA.$defs.jsonValue },
	type: "object",
	required: ["level", "message"],
	properties: {
		level: { enum: ["info", "success", "warning", "error"] },
		message: { type: "string", minLength: 1, maxLength: 4096 },
		detail: { type: "string", maxLength: 16384 },
		timeoutMs: { type: "number", minimum: 0, maximum: 60000 },
		id: { type: "string", minLength: 1, maxLength: 128 },
		actions: {
			type: "array",
			maxItems: 3,
			items: {
				type: "object",
				required: ["label", "commandId"],
				properties: {
					label: { type: "string", pattern: "\\S", maxLength: 128 },
					icon: { type: "string", pattern: "\\S", maxLength: 32 },
					commandId: { type: "string", pattern: "^\\S+$", maxLength: 256 },
					args: { $ref: "#/$defs/jsonValue" },
				},
				additionalProperties: false,
			},
		},
		progress: { type: "number", minimum: 0, maximum: 1 },
		persistent: { type: "boolean" },
		clearOnComplete: { type: "boolean" },
	},
	additionalProperties: false,
} satisfies JsonSchema;

export const PLUGIN_EVENT_SCHEMA = {
	oneOf: [
		{
			type: "object",
			required: [
				"type",
				"revision",
				"source",
				"changedLineIds",
				"changedWordIds",
			],
			properties: {
				type: { const: "document.changed" },
				revision: { type: "integer", minimum: 0 },
				source: { enum: ["user", "plugin", "host", "import"] },
				changedLineIds: { type: "array", items: id },
				changedWordIds: { type: "array", items: id },
			},
			additionalProperties: false,
		},
		...(["document.undo", "document.redo"] as const).map((type) => ({
			type: "object",
			required: ["type", "revision"],
			properties: {
				type: { const: type },
				revision: { type: "integer", minimum: 0 },
			},
			additionalProperties: false,
		})),
		{
			type: "object",
			required: ["type", "selection"],
			properties: {
				type: { const: "selection.changed" },
				selection: {
					type: "object",
					required: ["lineIds", "wordIds"],
					properties: {
						lineIds: { type: "array", items: id },
						wordIds: { type: "array", items: id },
					},
					additionalProperties: false,
				},
			},
			additionalProperties: false,
		},
	],
} satisfies JsonSchema;

const themeTokenValue = { type: "string", minLength: 1, maxLength: 256 };
const namedTokenGroup = (names: readonly string[]) => ({
	type: "object",
	properties: Object.fromEntries(names.map((name) => [name, themeTokenValue])),
	additionalProperties: false,
});
const themeBackgroundToken = {
	type: "object",
	required: ["kind"],
	properties: {
		kind: { enum: ["solid", "gradient", "none"] },
		value: { type: "string", minLength: 1, maxLength: 1024 },
	},
	additionalProperties: false,
};
const themeSurfaceBackground = {
	type: "object",
	required: ["kind"],
	properties: {
		kind: { enum: ["solid", "gradient", "image", "none"] },
		value: { type: "string", minLength: 1, maxLength: 1024 },
		scrim: { type: "string", minLength: 1, maxLength: 64 },
	},
	additionalProperties: false,
};
const themeSurfacesGroup = {
	type: "object",
	properties: Object.fromEntries(
		THEME_SURFACE_NAMES_V0.map((name) => [name, themeSurfaceBackground]),
	),
	additionalProperties: false,
};
const themeModeOverrides = {
	type: "object",
	properties: {
		color: namedTokenGroup(THEME_COLOR_TOKEN_NAMES_V0),
		lyrics: namedTokenGroup(THEME_LYRICS_TOKEN_NAMES_V0),
		spectrogram: namedTokenGroup(THEME_SPECTROGRAM_TOKEN_NAMES_V0),
		background: themeBackgroundToken,
		surfaces: themeSurfacesGroup,
	},
	additionalProperties: false,
};

export const THEME_TOKENS_SCHEMA = {
	type: "object",
	required: ["tokenVersion"],
	properties: {
		tokenVersion: { const: THEME_TOKEN_VERSION },
		color: namedTokenGroup(THEME_COLOR_TOKEN_NAMES_V0),
		font: {
			type: "object",
			properties: {
				family: { type: "string", minLength: 1, maxLength: 256 },
				monoFamily: { type: "string", minLength: 1, maxLength: 256 },
				scale: { type: "number", minimum: 0.5, maximum: 2 },
			},
			additionalProperties: false,
		},
		spacing: {
			type: "object",
			properties: {
				scale: { type: "number", minimum: 0.5, maximum: 2 },
				radius: { type: "string", minLength: 1, maxLength: 64 },
			},
			additionalProperties: false,
		},
		lyrics: namedTokenGroup(THEME_LYRICS_TOKEN_NAMES_V0),
		spectrogram: namedTokenGroup(THEME_SPECTROGRAM_TOKEN_NAMES_V0),
		background: themeBackgroundToken,
		surfaces: themeSurfacesGroup,
		light: themeModeOverrides,
		dark: themeModeOverrides,
	},
	additionalProperties: false,
} satisfies JsonSchema;

const assetName = {
	type: "string",
	minLength: 1,
	maxLength: 64,
	pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]*$",
};
export const THEME_ASSET_NAME_PATTERN = new RegExp(assetName.pattern);

export const THEME_PACKAGE_LIMITS = {
	maxAssets: 30,
	maxImageBytes: 3 * 1024 * 1024,
	maxFontBytes: 50 * 1024 * 1024,
	maxUnpackedBytes: 64 * 1024 * 1024,
} as const;

export const THEME_PACKAGE_ASSET_MIME_TYPES_V0 = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"image/svg+xml",
	"font/woff2",
	"font/woff",
	"font/ttf",
	"font/otf",
] as const;

export const THEME_PACKAGE_SCHEMA = {
	type: "object",
	required: ["packageVersion", "manifest", "tokens"],
	properties: {
		resources: packageResources,
		packageVersion: { const: 0 },
		// The manifest itself re-runs full manifest validation in the parser;
		// this keeps the discriminant errors readable.
		manifest: { type: "object" },
		tokens: { type: "object" },
		styles: {
			type: "object",
			maxProperties: 8,
			additionalProperties: {
				type: "string",
				minLength: 1,
				// Per-file cap; validateThemeCss enforces the same bound.
				maxLength: 131072,
			},
		},
		assets: {
			type: "object",
			maxProperties: THEME_PACKAGE_LIMITS.maxAssets,
			additionalProperties: {
				type: "object",
				required: ["mime", "data"],
				properties: {
					mime: { enum: [...THEME_PACKAGE_ASSET_MIME_TYPES_V0] },
					data: {
						type: "string",
						minLength: 1,
						maxLength: Math.ceil(THEME_PACKAGE_LIMITS.maxFontBytes / 3) * 4,
						pattern: "^[A-Za-z0-9+/]+={0,2}$",
					},
				},
				additionalProperties: false,
			},
		},
	},
	additionalProperties: false,
} satisfies JsonSchema;

export const FORM_RESULT_SCHEMA = {
	oneOf: [
		{
			type: "object",
			required: ["submitted", "values"],
			properties: {
				submitted: { const: true },
				action: { type: "string", minLength: 1, maxLength: 64 },
				values: {
					type: "object",
					maxProperties: 64,
					additionalProperties: {
						anyOf: [
							{ type: "string" },
							{ type: "number" },
							{ type: "boolean" },
						],
					},
				},
			},
			additionalProperties: false,
		},
		{
			type: "object",
			required: ["submitted"],
			properties: {
				submitted: { const: false },
				action: { type: "string", minLength: 1, maxLength: 64 },
			},
			additionalProperties: false,
		},
	],
} satisfies JsonSchema;

export const TRUSTED_JS_PLUGIN_PACKAGE_SCHEMA = {
	type: "object",
	required: ["packageVersion", "manifest", "code"],
	properties: {
		resources: packageResources,
		packageVersion: { const: 0 },
		manifest: { type: "object" },
		code: { type: "string", minLength: 1, maxLength: 16 * 1024 * 1024 },
	},
	additionalProperties: false,
} satisfies JsonSchema;

/** Request bodies are capped so a plugin cannot push megabytes through the host. */
export const HTTP_REQUEST_MAX_BODY_BYTES_V0 = 1024 * 1024;

/**
 * `network.http` request envelope. Absolute https URLs only (the host may
 * additionally allow http://localhost); text bodies; a bounded header set so
 * a plugin cannot smuggle credentials or hop-by-hop headers past the host.
 */
export const HTTP_REQUEST_SCHEMA = {
	type: "object",
	required: ["url"],
	properties: {
		url: { type: "string", minLength: 1, maxLength: 2048 },
		method: { enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
		headers: {
			type: "object",
			maxProperties: 32,
			additionalProperties: { type: "string", maxLength: 4096 },
		},
		body: { type: "string", maxLength: HTTP_REQUEST_MAX_BODY_BYTES_V0 },
		timeoutMs: { type: "integer", minimum: 1, maximum: 120_000 },
	},
	additionalProperties: false,
} satisfies JsonSchema;

export const REMOTE_PLUGIN_CATALOG_SCHEMA = {
	type: "object",
	required: ["catalogVersion", "plugins"],
	properties: {
		catalogVersion: { const: 0 },
		plugins: {
			type: "array",
			maxItems: 256,
			items: {
				type: "object",
				required: ["id", "name", "version", "channel", "apiVersion", "entry", "sha256"],
				properties: {
					id: baseManifestProperties.id,
					name: baseManifestProperties.name,
					version: baseManifestProperties.version,
					description: baseManifestProperties.description,
					author: baseManifestProperties.author,
					homepage: baseManifestProperties.homepage,
					channel: { enum: ["trusted-js", "theme"] },
					apiVersion: { type: "integer", minimum: 0 },
					capabilities: { type: "array", maxItems: 64, items: { enum: ALL_CAPABILITIES } },
					networkDomains: {
						type: "array",
						maxItems: 32,
						items: { type: "string", pattern: "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$" },
					},
					fileExtensions,
					// Relative path only: no scheme, no leading slash, no empty or
					// backslash segments. Dot-segment rejection happens in the parser.
					entry: {
						type: "string",
						minLength: 1,
						maxLength: 512,
						pattern: "^[A-Za-z0-9._~-]+(/[A-Za-z0-9._~-]+)*$",
					},
					sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
					platforms: {
						type: "array",
						minItems: 1,
						maxItems: 2,
						items: { enum: ["web", "desktop"] },
					},
					minAppVersion: baseManifestProperties.version,
					firstParty: { type: "boolean" },
				},
				additionalProperties: false,
			},
		},
	},
	additionalProperties: false,
} satisfies JsonSchema;

export const SCHEMA_CATALOG = {
	localizationOverride: LOCALIZATION_OVERRIDE_SCHEMA,
	iconsOverride: ICONS_OVERRIDE_SCHEMA,
	stringTable: STRING_TABLE_SCHEMA,
	manifest: PLUGIN_MANIFEST_SCHEMA,
	pluginDocument: PLUGIN_DOCUMENT_SCHEMA,
	lyricsApplyEdit: LYRICS_APPLY_EDIT_SCHEMA,
	form: FORM_SCHEMA_V0,
	formResult: FORM_RESULT_SCHEMA,
	notify: NOTIFY_PARAMS_SCHEMA,
	pluginEvent: PLUGIN_EVENT_SCHEMA,
	trustedJsPluginPackage: TRUSTED_JS_PLUGIN_PACKAGE_SCHEMA,
	httpRequest: HTTP_REQUEST_SCHEMA,
	remotePluginCatalog: REMOTE_PLUGIN_CATALOG_SCHEMA,
	themeTokens: THEME_TOKENS_SCHEMA,
	themePackage: THEME_PACKAGE_SCHEMA,
} as const;

export const functionManifestSchema = PLUGIN_MANIFEST_SCHEMA
	.oneOf[0] as JsonSchema;
export const themeManifestSchema = PLUGIN_MANIFEST_SCHEMA
	.oneOf[1] as JsonSchema;
export const lyricsApplyEditParamsSchema = LYRICS_APPLY_EDIT_SCHEMA;
export const notifyParamsSchema = NOTIFY_PARAMS_SCHEMA;
export const themeTokensSchema = THEME_TOKENS_SCHEMA;
