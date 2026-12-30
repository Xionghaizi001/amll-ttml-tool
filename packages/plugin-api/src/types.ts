export const PLUGIN_API_VERSION = 0 as const;
export const THEME_API_VERSION = 0 as const;
export const THEME_TOKEN_VERSION = 0 as const;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
	| JsonPrimitive
	| JsonValue[]
	| { [key: string]: JsonValue };

export type CoreCapability =
	| "lyrics.core"
	| "lyrics.ruby"
	| "lyrics.format"
	/** Notification permission. Missing declarations are silently dropped by the host. */
	| "ui.notify"
	| "ui.form"
	| "storage.kv"
	/** Local file access scoped to the user's selection and the current session. */
	| "files.local"
	/** List local models, request imports and run inference on desktop. */
	| "models.inference"
	/**
	 * Outbound HTTP through the host network port. Subject to the host's
	 * offline master switch; this host endpoint does not attach credentials.
	 */
	| "network.http";
export type ExtensionCapability = `extensions.${string}`;
export type Capability = CoreCapability | ExtensionCapability;

export type LocalizedText =
	| string
	| ({ default: string } & Record<string, string>);
export type EnablementExpr = string;

export type MenuLocation =
	| "menu.file"
	| "menu.edit"
	| "menu.tool"
	| "menu.help"
	| "toolbar.edit"
	| "toolbar.sync"
	| "context.lyricLine"
	| "context.lyricWord"
	| "sidebar.panel";

export interface CommandContribution {
	id: string;
	title: LocalizedText;
	category?: LocalizedText;
	enablement?: EnablementExpr;
	defaultKeys?: string[];
}

export interface MenuItemContribution {
	command: string;
	menu: MenuLocation;
	group?: string;
	order?: number;
	when?: EnablementExpr;
}

export interface SettingsPageContribution {
	id: string;
	title: LocalizedText;
	form: FormSchemaV0;
}

/**
 * Per-plugin cap on declarative title bar actions. The title bar is a
 * recovery-entry region; contributions there are icon-sized, count-limited
 * and rendered in a fixed slot that can never cover the mode switcher or
 * the window controls.
 */
export const TITLEBAR_ACTIONS_PER_PLUGIN_LIMIT_V0 = 3;

/**
 * Declarative title bar action: a command reference plus a whitelisted host
 * icon and a plain-text tooltip. No markup, callbacks or layout control.
 */
export interface TitleBarActionContribution {
	id?: string;
	command: string;
	icon: ActionIconV0;
	tooltip: LocalizedText;
	order?: number;
	when?: EnablementExpr;
}

/** Per-plugin cap on declared lyric format providers. */
export const FORMATS_PER_PLUGIN_LIMIT_V0 = 8;

/**
 * A declared lyric format provider; capabilities are descriptive metadata.
 * The plugin only converts text ↔ document structure; file picking, dirty
 * confirmation, project id, filename and the import transaction stay in the
 * host file flow, and providers return conversion data.
 */
export interface FormatContribution {
	/** Format id, prefixed with the plugin id (`<pluginId>.<name>`). */
	id: string;
	title: LocalizedText;
	/** Lowercase extensions without the dot; the first is the export extension. */
	extensions: string[];
	/** Enables importing files of this format via the trusted-js format provider. */
	import?: boolean;
	/** Enables exporting the document to this format. */
	export?: boolean;
}

export interface FunctionContributions {
	/** Published data-part names, each prefixed with pluginId.; at most 32. */
	themeParts?: string[];
	commands?: CommandContribution[];
	menus?: MenuItemContribution[];
	settings?: SettingsPageContribution[];
	titleBarActions?: TitleBarActionContribution[];
	formats?: FormatContribution[];
	/** Package resource entries (`strings/<name>.json`) merged into the table `host.i18n.t` reads; at most 16. */
	strings?: string[];
}

export const DEPENDENCIES_PER_PLUGIN_LIMIT_V0 = 16;

/** Presence, version and activation ordering only; grants no API or permissions. */
export interface PluginDependencyV0 {
	id: string;
	/** Non-empty node-semver range, at most 256 characters. */
	version: string;
	/** Defaults to false. An unavailable optional dependency does not block activation. */
	optional?: boolean;
}

export interface PluginManifestBase {
	/** Embedded PNG icon; no remote fetch. */
	icon?: string;
	id: string;
	name: string;
	version: string;
	description?: string;
	author?: string;
	homepage?: string;
	license?: string;
	dependencies?: PluginDependencyV0[];
	/** How the plugin runs while a required dependency is unavailable. Defaults to block. */
	dependencyFailureMode?: "block" | "partial";
	overrides?: PluginOverrideV0[];
	extensions?: Record<string, JsonValue>;
}

/** Declarative resources only; a required dependency on pluginId is mandatory. */
export interface PluginOverrideV0 {
	pluginId: string;
	kind: "localization" | "icons";
	/** Canonical package-relative JSON path, carried in package.resources. */
	entry: string;
}

/** Surface key -> plain LocalizedText; keys never address executable behavior. */
export type LocalizationOverridePayloadV0 = Record<string, LocalizedText>;
export type IconsOverridePayloadV0 = Record<string, ActionIconV0>;
/**
 * String key -> text, the shape of each `contributes.strings` resource. An
 * object may omit `default` when another file of the same table supplies it.
 */
export type StringTableV0 = Record<string, string | Record<string, string>>;
/** Package-relative JSON resources: override payloads and string tables. */
export type PackageResourcesV0 = Record<
	string,
	LocalizationOverridePayloadV0 | IconsOverridePayloadV0 | StringTableV0
>;

export type FunctionPluginRuntime = "builtin" | "trusted-js";
export type ActivationEvent =
	| "onStartup"
	| `onCommand:${string}`
	| "onDocumentChanged";

export interface FunctionPluginManifest extends PluginManifestBase {
	kind: "function";
	apiVersion: number;
	runtime: FunctionPluginRuntime;
	entry: string;
	capabilities: Capability[];
	/** HTTPS hostnames the plugin contacts through network.http. */
	networkDomains?: string[];
	/** Default suffixes for host.files.open; use `*.*` for any file. */
	fileExtensions?: string[];
	contributes?: FunctionContributions;
	activationEvents?: ActivationEvent[];
}

export interface ThemePluginManifest extends PluginManifestBase {
	kind: "theme";
	themeApiVersion: number;
	runtime: "none";
	appearance: "light" | "dark" | "both";
	tokens: string;
	styles?: string[];
	scope?: "global" | { pluginId: string };
}

export type PluginManifest = FunctionPluginManifest | ThemePluginManifest;

export interface PluginRubySegmentV0 {
	text: string;
	startTime: number;
	endTime: number;
}

export interface PluginWordV0 {
	id: string;
	text: string;
	startTime: number;
	endTime: number;
	emptyBeat: number;
	romanText: string;
	/** Host editor flag for a suspicious per-word romanization; absent means false. */
	romanWarning?: boolean;
	ruby?: PluginRubySegmentV0[];
}

export interface PluginLyricTrackV0<T> {
	/** The language currently edited through the ordinary line or word fields. */
	activeLanguage?: string;
	/** Stored values for the other languages. Use "und" for untagged lyrics. */
	alternatives: { language: string; value: T }[];
}

export interface PluginLocalizedLyricsV0 {
	translation?: PluginLyricTrackV0<string>;
	romanization?: PluginLyricTrackV0<string>;
	wordRomanization?: PluginLyricTrackV0<PluginRubySegmentV0[]>;
}

export interface PluginLineV0 {
	id: string;
	words: PluginWordV0[];
	translation: string;
	romanization: string;
	isBackground: boolean;
	isDuet: boolean;
	startTime: number;
	endTime: number;
	ignoreSync: boolean;
	localized?: PluginLocalizedLyricsV0;
}

export interface PluginMetadataEntryV0 {
	key: string;
	values: string[];
}

export interface PluginDocumentV0 {
	revision: number;
	lines: PluginLineV0[];
	metadata: PluginMetadataEntryV0[];
	/** Host-defined read-only namespaces. */
	extensions?: Record<string, JsonValue>;
}

export interface PluginSelectionV0 {
	lineIds: string[];
	wordIds: string[];
}

export type NewWordV0 = Omit<PluginWordV0, "id">;
export type NewLineV0 = Omit<PluginLineV0, "id" | "words"> & {
	words: NewWordV0[];
};
/** null removes Ruby; [] preserves an enabled, empty Ruby structure. */
export type PluginRubyPatchV0 = { ruby?: PluginRubySegmentV0[] | null };
export type PluginWordPatchV0 = Partial<Omit<PluginWordV0, "id" | "ruby">> & PluginRubyPatchV0;
export type PluginLinePatchV0 = Partial<Omit<PluginLineV0, "id" | "words">>;

export type DocumentOpV0 =
	| { op: "updateLine"; lineId: string; patch: PluginLinePatchV0 }
	| { op: "updateWord"; wordId: string; patch: PluginWordPatchV0 }
	| { op: "insertLine"; afterLineId: string | null; line: NewLineV0 }
	| { op: "removeLine"; lineId: string }
	| { op: "moveLine"; lineId: string; afterLineId: string | null }
	| {
		op: "insertWord";
		lineId: string;
		afterWordId: string | null;
		word: NewWordV0;
	}
	| { op: "removeWord"; wordId: string }
	| { op: "setMetadata"; entries: PluginMetadataEntryV0[] }
	| {
		op: "replaceDocument";
		lines: NewLineV0[];
		metadata: PluginMetadataEntryV0[];
	};

export interface LyricsApplyEditParams {
	expectedRevision: number;
	label: string;
	ops: DocumentOpV0[];
}

export type EditSource = "user" | "plugin" | "host" | "import";
export interface ApplyEditResult {
	revision: number;
	appliedOps: number;
}

export interface NotificationAction {
	/** The visible label, or the accessible name of an icon button. */
	label: string;
	/** Optional icon glyph. The button displays only the icon when supplied. */
	icon?: string;
	commandId: string;
	args?: JsonValue;
}

export interface NotifyParams {
	level: "info" | "success" | "warning" | "error";
	message: string;
	detail?: string;
	timeoutMs?: number;
	/** Sending again with the same ID replaces the notification within this source. */
	id?: string;
	actions?: readonly NotificationAction[];
	/** A fraction between 0 and 1, inclusive. */
	progress?: number;
	persistent?: boolean;
	/** Allows users to clear a persistent notification once it reaches 1. */
	clearOnComplete?: boolean;
}

export type PluginErrorCode =
	| "revision-conflict"
	| "permission-denied"
	| "invalid-params"
	| "not-found"
	| "unsupported-api-version"
	| "timeout"
	| "cancelled"
	| "payload-too-large"
	| "limit-exceeded"
	| "plugin-crashed"
	/** The host network port refused the call: offline switch on, or transport failure. */
	| "network-unavailable"
	| "internal";

export interface PluginError {
	code: PluginErrorCode;
	message: string;
	data?: JsonValue;
}

export type HostResult<T> =
	| { ok: true; value: T }
	| { ok: false; error: PluginError };

export type HttpMethodV0 = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Outbound HTTP request a plugin hands to the host network port
 * (`network.http`). Text bodies only in v0; the host adds no credentials and
 * the plugin cannot read any — signed-in identities stay behind host ports.
 */
export interface HttpRequestV0 {
	/** Absolute `https:` URL (the host may also accept `http://localhost`). */
	url: string;
	method?: HttpMethodV0;
	headers?: Record<string, string>;
	body?: string;
	/** Upper bound for the whole request, clamped by the host. */
	timeoutMs?: number;
}

export interface HttpResponseV0 {
	ok: boolean;
	status: number;
	statusText: string;
	headers: Record<string, string>;
	/** Response body decoded as UTF-8 text. */
	body: string;
}

/** Upper bound for one `network.download` response body, in bytes. */
export const HTTP_DOWNLOAD_MAX_BYTES_V0 = 256 * 1024 * 1024;

/** `network.download` response: same envelope as text HTTP, raw bytes body. */
export interface HttpBinaryResponseV0 extends Omit<HttpResponseV0, "body"> {
	body: ArrayBuffer;
}

export type PluginEventV0 =
	| {
		type: "document.changed";
		revision: number;
		source: EditSource;
		changedLineIds: string[];
		changedWordIds: string[];
	}
	| { type: "document.undo"; revision: number }
	| { type: "document.redo"; revision: number }
	| { type: "selection.changed"; selection: PluginSelectionV0 };

/**
 * Upper bound on the text payload of one format conversion, in UTF-16 units.
 * Oversized files fail before conversion.
 */
export const FORMAT_CONVERSION_TEXT_LIMIT_V0 = 1024 * 1024;

/** Trusted-js package carried by the store zip container. */
export interface TrustedJsPluginPackageV0 {
	packageVersion: 0;
	manifest: FunctionPluginManifest & { runtime: "trusted-js" };
	/** UTF-8 JavaScript source for manifest.entry. */
	code: string;
	resources?: PackageResourcesV0;
}

export const REMOTE_PLUGIN_CATALOG_VERSION = 0 as const;

export type RemotePluginChannelV0 = "trusted-js" | "theme";
export type RemotePluginPlatformV0 = "web" | "desktop";

/**
 * One shelf entry of the remote plugin catalog. The same catalog document
 * serves every distribution channel (trusted-js modules,
 * theme packages) so the store never needs a second manifest protocol.
 * `entry` is relative to the provider catalog directory. The platforms
 * filter is an operational knob, never a security boundary.
 */
export interface RemotePluginCatalogEntryV0 {
	id: string;
	name: string;
	version: string;
	description?: string;
	author?: string;
	homepage?: string;
	channel: RemotePluginChannelV0;
	/** Plugin API version (trusted-js) or theme API version the artifact targets. */
	apiVersion: number;
	/** Declarations for direct trusted-js modules; packaged plugins use their manifest. */
	capabilities?: Capability[];
	networkDomains?: string[];
	fileExtensions?: string[];
	/** Artifact path relative to the provider catalog directory. */
	entry: string;
	/** Hex sha-256 of the artifact — the content-addressing red line for immutable delivery. */
	sha256: string;
	platforms?: RemotePluginPlatformV0[];
	minAppVersion?: string;
	/**
	 * First-party artifact published by the app's own CI alongside the app.
	 * Identifies an official source for display and update policy. Remote
	 * entries still require user consent; only modules bundled into the app
	 * may skip the remote consent gate.
	 */
	firstParty?: boolean;
}

/** Static or API-backed source; only the host-defined same-origin source is official. */
export interface StoreProviderV0 {
	id: string;
	name: string;
	catalogUrl: string;
	official: boolean;
}

export interface RemotePluginCatalogV0 {
	catalogVersion: typeof REMOTE_PLUGIN_CATALOG_VERSION;
	plugins: RemotePluginCatalogEntryV0[];
}

export type FormValueV0 = string | number | boolean;

export const ACTION_FLUENT_ICON_NAMES_V0 = [
	"AddRegular",
	"ArrowDownRegular",
	"ArrowLeftRegular",
	"ArrowResetRegular",
	"ArrowRightRegular",
	"ArrowUpRegular",
	"CheckmarkCircleRegular",
	"CheckmarkRegular",
	"ChevronDownRegular",
	"ChevronLeftRegular",
	"ChevronRightRegular",
	"ChevronUpRegular",
	"ClockRegular",
	"CopyRegular",
	"CutRegular",
	"DeleteRegular",
	"DismissRegular",
	"DocumentRegular",
	"EditRegular",
	"ErrorCircleRegular",
	"EyeOffRegular",
	"EyeRegular",
	"FolderOpenRegular",
	"HistoryRegular",
	"HomeRegular",
	"ImageRegular",
	"InfoRegular",
	"LinkRegular",
	"LockClosedRegular",
	"MusicNote1Regular",
	"OpenRegular",
	"PauseRegular",
	"PersonRegular",
	"PlayRegular",
	"QuestionCircleRegular",
	"SaveRegular",
	"SearchRegular",
	"SettingsRegular",
	"StopRegular",
	"SubtractRegular",
	"TimerRegular",
	"TranslateRegular",
	"WarningRegular",
] as const;

export type ActionFluentIconNameV0 =
	(typeof ACTION_FLUENT_ICON_NAMES_V0)[number];

export interface ActionIconV0 {
	source: "@fluentui/react-icons";
	name: ActionFluentIconNameV0;
}

export interface FormConditionV0 {
	field: string;
	equals: FormValueV0;
}

export interface FormOptionV0 {
	value: string;
	label: LocalizedText;
	disabled?: boolean;
}

export interface FormFieldPresentationV0 {
	visibleWhen?: FormConditionV0;
	labelPlacement?: "top" | "hidden";
	controlSize?: "small" | "medium";
}

export type FormFieldV0 =
	| ({
		kind: "text";
		key: string;
		label: LocalizedText;
		default?: string;
		placeholder?: string;
		required?: boolean;
		maxLength?: number;
		multiline?: boolean;
	} & FormFieldPresentationV0)
	| ({
		kind: "number";
		key: string;
		label: LocalizedText;
		default?: number;
		min?: number;
		max?: number;
		step?: number;
		required?: boolean;
	} & FormFieldPresentationV0)
	| ({
		kind: "boolean";
		key: string;
		label: LocalizedText;
		default?: boolean;
	} & FormFieldPresentationV0)
	| ({
		kind: "select" | "radio";
		key: string;
		label: LocalizedText;
		options: FormOptionV0[];
		default?: string;
		orientation?: "vertical" | "horizontal";
	} & FormFieldPresentationV0)
	| ({
		kind: "note";
		text: LocalizedText;
		tone?: "default" | "muted";
	} & Pick<FormFieldPresentationV0, "visibleWhen">)
	| {
		kind: "group";
		id: string;
		label?: LocalizedText;
		visibleWhen?: FormConditionV0;
		fields: FormFieldV0[];
	};

export interface FormActionV0 {
	id: string;
	label: LocalizedText;
	/** "submit" resolves with sanitized values; "cancel" resolves without. Defaults to "submit". */
	role?: "submit" | "cancel";
	/** Defaults to "primary" for submit actions and "neutral" for cancel actions. */
	tone?: "primary" | "danger" | "neutral";
}

export interface FormSchemaV0 {
	title: LocalizedText;
	description?: LocalizedText;
	fields: FormFieldV0[];
	size?: "small" | "medium" | "large";
	submitLabel?: LocalizedText;
	cancelLabel?: LocalizedText;
	/** Replaces the default cancel/apply footer; the legacy submit/cancel labels are ignored when set. */
	actions?: FormActionV0[];
}

export type FormResultV0 =
	| { submitted: true; action?: string; values: Record<string, FormValueV0> }
	| { submitted: false; action?: string };

/**
 * Named token contract (v0). Unknown token names are rejected so a future
 * tokenVersion bump can add names without silently ignoring typos today.
 */
export const THEME_COLOR_TOKEN_NAMES_V0 = [
	"panelBackground",
	"textPrimary",
	"textSecondary",
	"accent",
	"border",
	"danger",
] as const;
export type ThemeColorTokenNameV0 = (typeof THEME_COLOR_TOKEN_NAMES_V0)[number];

export const THEME_LYRICS_TOKEN_NAMES_V0 = [
	"lineBackground",
	"lineSelectedBackground",
	"lineHoverBackground",
	"wordText",
	"wordSecondaryText",
	"wordHighlight",
] as const;
export type ThemeLyricsTokenNameV0 =
	(typeof THEME_LYRICS_TOKEN_NAMES_V0)[number];

export const THEME_SPECTROGRAM_TOKEN_NAMES_V0 = [
	"background",
	"playhead",
	"lineSegment",
	"wordSegment",
	"gapSegment",
	"waveform",
] as const;
export type ThemeSpectrogramTokenNameV0 =
	(typeof THEME_SPECTROGRAM_TOKEN_NAMES_V0)[number];

/**
 * Stable styling hooks exposed by the host. Theme package CSS may only select
 * inside these `data-slot`/`data-part` scopes; everything else (protected dialogs,
 * permission prompts, the plugin manager, toasts) lives outside them.
 */
export const THEME_SLOT_NAMES_V0 = [
	"app-root",
	"background-layer",
	"title-bar",
	"ribbon-bar",
	"sidebar",
	"lyric-editor",
	"preview",
	"audio-controls",
	"spectrogram",
	"plugin-form",
] as const;
export type ThemeSlotNameV0 = (typeof THEME_SLOT_NAMES_V0)[number];

export const THEME_PART_NAMES_V0 = [
	"lyric-line",
	"lyric-word",
	"form-field",
	"form-group",
	"form-note",
	"form-footer",
] as const;
export type ThemePartNameV0 = (typeof THEME_PART_NAMES_V0)[number];

/**
 * UI surfaces whose background a theme (or the user) may replace. Modal
 * surfaces form a fallback chain small → medium → large: styling the medium
 * or small size therefore requires the large one to be defined too.
 */
export const THEME_SURFACE_NAMES_V0 = [
	"appRoot",
	"titleBar",
	"ribbonBar",
	"dropdownMenu",
	"playControls",
	"modalLarge",
	"modalMedium",
	"modalSmall",
] as const;
export type ThemeSurfaceNameV0 = (typeof THEME_SURFACE_NAMES_V0)[number];

export interface ThemeTokenColorsV0
	extends Partial<Record<ThemeColorTokenNameV0, string>> { }
export interface ThemeTokenLyricsV0
	extends Partial<Record<ThemeLyricsTokenNameV0, string>> { }
export interface ThemeTokenSpectrogramV0
	extends Partial<Record<ThemeSpectrogramTokenNameV0, string>> { }
export interface ThemeTokenBackgroundV0 {
	kind: "solid" | "gradient" | "none";
	value?: string;
}

/**
 * Background of one UI surface. `image` values must reference a package
 * asset (`asset:<name>`); `scrim` is an overlay color painted above the
 * image to keep text readable.
 */
export interface ThemeSurfaceBackgroundV0 {
	kind: "solid" | "gradient" | "image" | "none";
	value?: string;
	scrim?: string;
}

export interface ThemeTokenSurfacesV0
	extends Partial<Record<ThemeSurfaceNameV0, ThemeSurfaceBackgroundV0>> { }

/** Appearance-specific overrides layered on top of the base token groups. */
export interface ThemeTokenModeOverridesV0 {
	color?: ThemeTokenColorsV0;
	lyrics?: ThemeTokenLyricsV0;
	spectrogram?: ThemeTokenSpectrogramV0;
	background?: ThemeTokenBackgroundV0;
	surfaces?: ThemeTokenSurfacesV0;
}

export interface ThemeTokensV0 {
	tokenVersion: number;
	color?: ThemeTokenColorsV0;
	font?: { family?: string; monoFamily?: string; scale?: number };
	spacing?: { scale?: number; radius?: string };
	lyrics?: ThemeTokenLyricsV0;
	spectrogram?: ThemeTokenSpectrogramV0;
	background?: ThemeTokenBackgroundV0;
	surfaces?: ThemeTokenSurfacesV0;
	light?: ThemeTokenModeOverridesV0;
	dark?: ThemeTokenModeOverridesV0;
}

/** Binary asset carried by a theme package, referenced from CSS as `asset:<name>`. */
export interface ThemePackageAssetV0 {
	mime: string;
	/** base64 without data: prefix */
	data: string;
}

/**
 * Self-contained, declarative theme package: manifest + tokens + validated
 * CSS text + inline assets. The host never fetches remote resources for a
 * theme; assets become local object URLs at apply time.
 */
export interface ThemePackageV0 {
	resources?: PackageResourcesV0;
	packageVersion: 0;
	manifest: ThemePluginManifest;
	tokens: ThemeTokensV0;
	/** package-relative path -> CSS text; keys must cover manifest.styles */
	styles?: Record<string, string>;
	/** asset name -> asset; names are referenced from CSS via url(asset:<name>) */
	assets?: Record<string, ThemePackageAssetV0>;
}

export interface ParseIssue {
	path: string;
	message: string;
}

export type ParseResult<T> =
	| { ok: true; value: T }
	| { ok: false; issues: ParseIssue[] };
