import type {
	DocumentOpV0,
	Capability,
	FormResultV0,
	FormSchemaV0,
	HostResult,
	HttpBinaryResponseV0,
	HttpRequestV0,
	HttpResponseV0,
	JsonValue,
	LocalizedText,
	MenuItemContribution,
	MenuLocation,
	NotifyParams,
	PluginDocumentV0,
	PluginSelectionV0,
	TitleBarActionContribution,
} from "@amll-ttml-tool/plugin-api";
import {
	applyDocumentOpsV0,
	FILE_EXTENSION_WILDCARD_WARNING,
	formatPluginString,
	HTTP_DOWNLOAD_MAX_BYTES_V0,
	localizeText,
	normalizeFileExtensions,
	parseHttpRequest,
	parseFormSchema,
	TITLEBAR_ACTIONS_PER_PLUGIN_LIMIT_V0,
} from "@amll-ttml-tool/plugin-api";
import type {
	DisposableV0,
	DocumentChangedEventV0,
	TrustedJsApplyEditOptionsV0,
	TrustedJsAudioFileV0,
	TrustedJsAudioProcessorV0,
	TrustedJsAudioProviderV0,
	TrustedJsAudioFetchResultV0,
	TrustedJsCommandRegistrationV0,
	TrustedJsFileV0,
	TrustedJsFormatProviderV0,
	TrustedJsHostV0,
	TrustedJsModeV0,
	TrustedJsRomanizationPredictorV0,
	TrustedJsProjectInfoV0,
	TrustedJsTrustedViewV0,
} from "../host";
import { fetchAudioFromProvider, resolveAudioProviderOptions, resolveAudioSource, TRUSTED_JS_SDK_VERSION, validateAudioProcessor } from "../host";

export interface MockTrustedJsHostOptions {
	audioQuality?: import("../host").TrustedJsAudioQualityV0;
	audioProviderOptions?: Record<string, Record<string, boolean | string>>;
	segmentation?: TrustedJsHostV0["segmentation"];
	/** Scripted local inference. Unscripted operations behave like the web host. */
	models?: Partial<TrustedJsHostV0["models"]>;
	github?: TrustedJsHostV0["github"];
	pluginId: string;
	capabilities?: readonly Capability[];
	fileExtensions?: readonly string[];
	development?: boolean;
	onNotificationDropped?: () => void;
	notificationSources?: { id: string; name: string }[];
	document?: PluginDocumentV0;
	selection?: PluginSelectionV0;
	project?: TrustedJsProjectInfoV0;
	onShowForm?: (schema: FormSchemaV0) => FormResultV0 | Promise<FormResultV0>;
	onNotify?: (params: NotifyParams) => void;
	/** Scripted transport for `network.request`; absent = every request fails as unavailable. */
	onRequest?: (
		request: HttpRequestV0,
	) => HttpResponseV0 | Promise<HttpResponseV0>;
	/** Scripted transport for `network.download`; absent = every download fails as unavailable. */
	onDownload?: (
		request: HttpRequestV0,
	) => HttpBinaryResponseV0 | Promise<HttpBinaryResponseV0>;
	/** Scripted decoder for `audio.load`; throw to simulate a decode failure. */
	onLoadAudio?: (file: TrustedJsAudioFileV0) => void | Promise<void>;
	/** Scripted file selection. Return null to simulate cancellation. */
	onOpenFile?: (
		mode: "read" | "readwrite",
		extensions?: readonly string[],
	) =>
		| { name: string; bytes: ArrayBuffer }
		| null
		| Promise<{ name: string; bytes: ArrayBuffer } | null>;
	/** Starts the host with the offline switch on. */
	offline?: boolean;
	/** Merged string table, as `resolvePluginStrings` returns for a package. */
	strings?: Record<string, LocalizedText>;
	/** Initial host locale; defaults to `en`. */
	locale?: string;
	/** Answer to the host's discard-unsaved-changes prompt for `project.importDocument`; defaults to confirm. */
	onConfirmImport?: () => boolean | Promise<boolean>;
}

/** One committed `applyEdit` call, for asserting single-transaction behavior. */
export interface MockTrustedJsEditRecord {
	label: string;
	appliedOps: number;
	revision: number;
}

const emptyDocument = (): PluginDocumentV0 => ({
	revision: 0,
	lines: [],
	metadata: [],
});

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

class Registrations<T> {
	private readonly entries = new Map<string, T>();

	constructor(private readonly what: string) {}

	add(id: string, entry: T): DisposableV0 {
		if (this.entries.has(id))
			throw new Error(`${this.what} ${id} is already registered`);
		this.entries.set(id, entry);
		return {
			dispose: () => {
				if (this.entries.get(id) === entry) this.entries.delete(id);
			},
		};
	}

	get(id: string): T | undefined {
		return this.entries.get(id);
	}

	ids(): string[] {
		return [...this.entries.keys()];
	}

	values(): T[] {
		return [...this.entries.values()];
	}

	clear(): void {
		this.entries.clear();
	}
}

const diffIds = <T extends { id: string }>(
	before: readonly T[],
	after: readonly T[],
): string[] => {
	const previous = new Map(before.map((item) => [item.id, item]));
	const next = new Map(after.map((item) => [item.id, item]));
	const changed = new Set<string>();
	for (const [id, item] of next)
		if (JSON.stringify(previous.get(id)) !== JSON.stringify(item))
			changed.add(id);
	for (const id of previous.keys()) if (!next.has(id)) changed.add(id);
	return [...changed];
};

/**
 * In-memory `TrustedJsHostV0` for running a plugin module in Node without the
 * application: a projected document with revision + undo, namespaced command,
 * menu, title bar, format and view registries, an isolated kv map and
 * scripted form/notify hooks. Semantics mirror the real host closely enough
 * that the same plugin source and the same contract suite run against both.
 */
export class MockTrustedJsHost implements TrustedJsHostV0 {
	readonly segmentation: TrustedJsHostV0["segmentation"] = {
		isKanaOnly: (text) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			if (!this.options.segmentation)
				throw new Error("Segmentation port not configured");
			return this.options.segmentation.isKanaOnly(text);
		},
		segmentText: async (input, segments) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			if (!this.options.segmentation)
				throw new Error("Segmentation port not configured");
			const result = await this.options.segmentation.segmentText(
				input,
				segments,
			);
			if (this.disposed) throw new Error("Plugin host is disposed");
			return result;
		},
	};
	/** Active romanization predictors, latest last. */
	readonly romanizationPredictors: TrustedJsRomanizationPredictorV0[] = [];
	readonly romanization: TrustedJsHostV0["romanization"] = {
		registerPredictor: (predict) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			this.romanizationPredictors.push(predict);
			return {
				dispose: () => {
					const index = this.romanizationPredictors.indexOf(predict);
					if (index >= 0) this.romanizationPredictors.splice(index, 1);
				},
			};
		},
	};
	readonly sdkVersion = TRUSTED_JS_SDK_VERSION;
	readonly pluginId: string;
	readonly notifications: NotifyParams[] = [];
	readonly shownForms: FormSchemaV0[] = [];
	readonly edits: MockTrustedJsEditRecord[] = [];
	/** Every request that passed validation, in order (offline ones included). */
	readonly requests: HttpRequestV0[] = [];
	/** Every audio file accepted by `audio.load`, in order. */
	readonly loadedAudio: { name: string; type?: string; byteLength: number }[] =
		[];

	private snapshot: PluginDocumentV0;
	private selectionState: PluginSelectionV0;
	private readonly undoStack: PluginDocumentV0[] = [];
	private readonly changeListeners = new Set<
		(event: DocumentChangedEventV0) => void
	>();
	private readonly commandRegistry =
		new Registrations<TrustedJsCommandRegistrationV0>("Command");
	private readonly menuRegistry = new Registrations<
		MenuItemContribution & { id: string }
	>("Menu contribution");
	private readonly titleBarRegistry = new Registrations<
		TitleBarActionContribution & { id: string }
	>("Title bar action");
	private readonly formatRegistry =
		new Registrations<TrustedJsFormatProviderV0>("Format");
	private readonly modeRegistry = new Registrations<TrustedJsModeV0>("Mode");
	private readonly viewRegistry = new Registrations<TrustedJsTrustedViewV0>(
		"Trusted view",
	);
	private readonly kvStore = new Map<string, JsonValue>();
	private currentFile?: TrustedJsFileV0;
	private fileSession = 0;
	private readonly selectionListeners = new Set<
		(selection: PluginSelectionV0) => void
	>();
	private readonly openViewIds = new Set<string>();
	private projectInfo: TrustedJsProjectInfoV0;
	private offlineState: boolean;
	private localeState: string;
	private readonly localeListeners = new Set<(locale: string) => void>();
	private readonly audioProviders = new Map<string, TrustedJsAudioProviderV0>();
	private readonly audioProcessors = new Map<string, { processor: TrustedJsAudioProcessorV0 }>();
	private readonly audioTracks = new Map<
		string,
		import("../host").TrustedJsAudioTrackStateV0
	>();
	private idSequence = 0;

	constructor(private readonly options: MockTrustedJsHostOptions) {
		this.pluginId = options.pluginId;
		this.snapshot = clone(options.document ?? emptyDocument());
		this.selectionState = clone(
			options.selection ?? { lineIds: [], wordIds: [] },
		);
		this.projectInfo = clone(
			options.project ?? { projectId: "mock-project", fileName: "lyric.ttml" },
		);
		this.offlineState = options.offline ?? false;
		this.localeState = options.locale ?? "en";
	}

	private requireOwnNamespace(id: string, what: string): void {
		if (!id.startsWith(`${this.pluginId}.`))
			throw new Error(
				`Plugin ${this.pluginId} cannot register ${what} ${id} outside its own namespace`,
			);
	}

	readonly document: TrustedJsHostV0["document"] = (() => {
		// `this` inside the getter would be the literal, so capture the host.
		const host = this;
		return {
			readSnapshot: () => clone(host.snapshot),
			get revision() {
				return host.snapshot.revision;
			},
			applyEdit: (ops, label, options) => host.applyEdit(ops, label, options),
			onChanged: (listener) => {
				host.changeListeners.add(listener);
				return { dispose: () => host.changeListeners.delete(listener) };
			},
		} satisfies TrustedJsHostV0["document"];
	})();

	/** Last reveal request. DOM gestures and menus are exercised in the browser, not this mock. */
	private disposed = false;
	readonly revealedLines: string[] = [];
	readonly editor: TrustedJsHostV0["editor"] = {
		revealLine: (id) => {
			if (this.disposed) throw new Error("Plugin editor is disposed");
			if (!this.document.readSnapshot().lines.some((line) => line.id === id))
				throw new Error("Unknown lyric line");
			this.setSelection({ lineIds: [id], wordIds: [] });
			this.revealedLines.push(id);
		},
		useLineList: () => ({
			isDragging: false,
			isDraggingSource: false,
			onPointerDown: () => {},
		}),
		LineContextMenu: ({ children }) => children,
	};
	readonly selection: TrustedJsHostV0["selection"] = {
		get: () => clone(this.selectionState),
		onChanged: (listener) => {
			this.selectionListeners.add(listener);
			return { dispose: () => this.selectionListeners.delete(listener) };
		},
	};

	readonly project: TrustedJsHostV0["project"] = {
		getInfo: () => clone(this.projectInfo),
		importDocument: async ({ lines, metadata }, label) => {
			if (!(await (this.options.onConfirmImport?.() ?? true)))
				return {
					ok: false,
					error: { code: "cancelled", message: "Import was not confirmed" },
				};
			const result = this.applyEdit(
				[{ op: "replaceDocument", lines, metadata }],
				label,
			);
			if (!result.ok) return result;
			this.currentFile = undefined;
			this.fileSession++;
			this.idSequence += 1;
			this.projectInfo = {
				...this.projectInfo,
				projectId: `mock-project-${this.idSequence}`,
			};
			this.setSelection({ lineIds: [], wordIds: [] });
			return { ok: true, value: { revision: result.value.revision } };
		},
	};

	private audioState: import("../host").TrustedJsAudioStateV0 = {
		engineState: "idle",
		loaded: false,
		durationMs: 0,
		currentTimeMs: 0,
		playbackRate: 1,
	};
	private bpmState: import("../host").TrustedJsBpmStateV0 = {
		status: "idle",
		scale: 1,
		followPlaybackRate: true,
		showBeatLines: false,
		tapMode: "off",
	};
	private analysisState = this.bpmState;
	private audioListeners = new Set<
		(state: import("../host").TrustedJsAudioStateV0) => void
	>();
	private bpmListeners = new Set<
		(state: import("../host").TrustedJsBpmStateV0) => void
	>();
	private tapListener: ((time: number) => void) | undefined;
	private emitBpm = () => {
		for (const listener of this.bpmListeners) listener(clone(this.bpmState));
	};
	setAudioState(state: import("../host").TrustedJsAudioStateV0) {
		this.audioState = clone(state);
		for (const listener of this.audioListeners) listener(clone(state));
	}
	setBpmAnalysis(state: import("../host").TrustedJsBpmStateV0) {
		this.analysisState = clone(state);
		this.bpmState = clone(state);
		this.emitBpm();
	}
	readonly audio: TrustedJsHostV0["audio"] = {
		getState: () => clone(this.audioState),
		registerProcessor: (processor) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			validateAudioProcessor(processor);
			const id = processor.processorId;
			if (this.audioProcessors.has(id))
				throw new Error(`Audio processor already registered: ${id}`);
			const entry = { processor };
			this.audioProcessors.set(id, entry);
			return { dispose: () => {
				if (this.audioProcessors.get(id) === entry) this.audioProcessors.delete(id);
			} };
		},
		registerTrack: (options) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			const id = typeof options?.trackId === "string" ? options.trackId.trim() : "";
			const name = typeof options?.name === "string" ? options.name.trim() : "";
			if (!id || id === "main" || !name)
				throw new Error("Invalid audio track declaration");
			if (this.audioTracks.has(id))
				throw new Error(`Audio track already registered: ${id}`);
			const volume =
				options.volume === undefined
					? 1
					: Math.max(0, Math.min(1, options.volume));
			const state: import("../host").TrustedJsAudioTrackStateV0 = {
				id,
				name,
				volume,
				loaded: false,
				durationMs: 0,
			};
			this.audioTracks.set(id, state);
			const assertLive = () => {
				if (this.disposed || this.audioTracks.get(id) !== state)
					throw new Error(`Audio track is disposed: ${id}`);
			};
			return {
				id,
				getState: () => {
					assertLive();
					return clone(state);
				},
				setName: (nextName) => {
					assertLive();
					const trimmed = typeof nextName === "string" ? nextName.trim() : "";
					if (!trimmed) throw new Error("Audio track name must be a non-empty string");
					state.name = trimmed;
				},
				setVolume: (nextVolume) => {
					assertLive();
					if (!Number.isFinite(nextVolume))
						throw new Error("Audio track volume must be a finite number");
					state.volume = Math.max(0, Math.min(1, nextVolume));
				},
				load: async (file) => {
					if (this.disposed || this.audioTracks.get(id) !== state)
						return { ok: false, error: { code: "cancelled", message: `Audio track is disposed: ${id}` } };
					if (!file?.name || !file.data || file.data.byteLength === 0)
						return { ok: false, error: { code: "invalid-params", message: "Expected a non-empty ArrayBuffer and an audio file name" } };
					state.loaded = true;
					return { ok: true, value: null };
				},
				generateSpectrogram: async (specOptions) => {
					if (this.disposed || this.audioTracks.get(id) !== state)
						return { ok: false, error: { code: "cancelled", message: `Audio track is disposed: ${id}` } };
					if (
						specOptions?.file !== undefined &&
						(!specOptions.file.name ||
							!specOptions.file.data ||
							specOptions.file.data.byteLength === 0)
					)
						return { ok: false, error: { code: "invalid-params", message: "Expected a non-empty ArrayBuffer and an audio file name" } };
					if (!specOptions?.file && !state.loaded)
						return { ok: false, error: { code: "invalid-params", message: "No audio file loaded for this track" } };
					return { ok: true, value: null };
				},
				dispose: () => {
					if (this.audioTracks.get(id) === state) this.audioTracks.delete(id);
				},
			};
		},
		getTracks: () => [...this.audioTracks.values()].map((t) => clone(t)),
		registerProvider: (provider) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			if (!provider?.providerId || !provider.name || !provider.supports?.quality?.length || typeof provider.fetch !== "function")
				throw new Error("Invalid audio provider declaration");
			if (this.audioProviders.has(provider.providerId))
				throw new Error(`Audio provider already registered: ${provider.providerId}`);
			this.audioProviders.set(provider.providerId, provider);
			return { dispose: () => { if (this.audioProviders.get(provider.providerId) === provider) this.audioProviders.delete(provider.providerId); } };
		},
		fetch: async (request) => {
			if (this.disposed) return { ok: false, error: { category: "cancelled", message: "mock host is disposed", retryable: false } };
			if (!request?.source) return { ok: false, error: { category: "unsupported-source", message: "audio source is required", retryable: false } };
			const quality = request.quality ?? this.options.audioQuality;
			const resolved = resolveAudioSource(request.source);
			const matching = resolved && [...this.audioProviders.values()].filter(provider =>
				(request.providerId === undefined || provider.providerId === request.providerId) &&
				resolved.matches(provider),
			);
			if (!resolved || !matching?.length) return { ok: false, error: { category: "unsupported-source", message: "no audio provider supports this source", retryable: false } };
			const providers = matching.filter(p => quality === undefined || p.supports.quality.includes(quality))
				.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || (a.providerId < b.providerId ? -1 : 1));
			if (!providers.length) return { ok: false, error: { category: "unavailable", message: `No matching audio provider supports quality: ${quality}`, providerId: request.providerId, retryable: false } };
			const signal = request.signal ?? new AbortController().signal;
			let last: TrustedJsAudioFetchResultV0 | undefined;
			for (const provider of providers) {
				if (signal.aborted) return { ok: false, error: { category: "cancelled", message: "audio fetch cancelled", retryable: false } };
				try {
					const result = await fetchAudioFromProvider(provider, {
						source: { ...resolved.source }, quality, signal,
						options: resolveAudioProviderOptions(provider, request.options, this.options.audioProviderOptions?.[provider.providerId]),
					});
					if (signal.aborted) return { ok: false, error: { category: "cancelled", message: "audio fetch cancelled", retryable: false } };
					if (result.ok) return { ...result, source: resolved.source, providerId: provider.providerId };
					const normalized = { ok: false as const, error: { ...result.error, providerId: provider.providerId } };
					if (result.error.retryable !== true || !["unavailable", "network", "rate-limited", "provider-error"].includes(result.error.category)) return normalized;
					last = normalized;
				} catch (error) {
					if (signal.aborted) return { ok: false, error: { category: "cancelled", message: "audio fetch cancelled", retryable: false } };
					return { ok: false, error: { category: "provider-error", message: "audio provider failed", providerId: provider.providerId, retryable: false } };
				}
			}
			return last ?? { ok: false, error: { category: "unavailable", message: "audio providers unavailable", retryable: true } };
		},
		load: async (file) => {
			if (this.disposed)
				return {
					ok: false,
					error: { code: "cancelled", message: "mock host is disposed" },
				};
			if (
				!file ||
				typeof file.name !== "string" ||
				!/\.[A-Za-z0-9]+$/.test(file.name) ||
				!(file.data instanceof ArrayBuffer) ||
				file.data.byteLength === 0
			)
				return {
					ok: false,
					error: {
						code: "invalid-params",
						message: "expected a named audio file with data",
					},
				};
			try {
				await this.options.onLoadAudio?.(file);
			} catch (error) {
				return {
					ok: false,
					error: {
						code: "internal",
						message: String(error instanceof Error ? error.message : error),
					},
				};
			}
			this.loadedAudio.push({
				name: file.name,
				type: file.type,
				byteLength: file.data.byteLength,
			});
			this.setAudioState({
				...this.audioState,
				engineState: "ready",
				loaded: true,
				currentTimeMs: 0,
			});
			return { ok: true, value: null };
		},
		onChanged: (listener) => {
			this.audioListeners.add(listener);
			return {
				dispose: () => {
					this.audioListeners.delete(listener);
				},
			};
		},
	};
	readonly bpm: TrustedJsHostV0["bpm"] = {
		getState: () => clone(this.bpmState),
		onChanged: (listener) => {
			this.bpmListeners.add(listener);
			return {
				dispose: () => {
					this.bpmListeners.delete(listener);
				},
			};
		},
		connect: (viewId, listener) => {
			this.requireOwnNamespace(viewId, "BPM view");
			if (this.tapListener)
				throw new Error("A BPM provider is already connected");
			this.tapListener = listener;
			return {
				dispose: () => {
					if (this.tapListener === listener) {
						this.tapListener = undefined;
						this.bpmState = { ...this.bpmState, tapMode: "off" };
						this.emitBpm();
					}
				},
			};
		},
		setTapMode: (mode) => {
			if (!["off", "key", "spectrogram"].includes(mode))
				throw new Error("Invalid tap mode");
			this.bpmState = { ...this.bpmState, tapMode: mode };
			this.emitBpm();
		},
		getTapKeyLabel: () => "Space",
		applyCalibration: (result) => {
			if (!Number.isFinite(result.bpm) || result.bpm < 20 || result.bpm > 400)
				throw new Error("Invalid beat result");
			this.bpmState = {
				...this.bpmState,
				...clone(result),
				status: "completed",
				scale: 1,
				calculationTimeMs: 0,
			};
			this.emitBpm();
		},
		setScale: (scale) => {
			if (!Number.isFinite(scale) || scale < 1 / 64 || scale > 64)
				throw new Error("Invalid BPM scale");
			this.bpmState = { ...this.bpmState, scale };
			this.emitBpm();
		},
		setFollowPlaybackRate: (value) => {
			if (typeof value !== "boolean") throw new Error("Expected boolean");
			this.bpmState = { ...this.bpmState, followPlaybackRate: value };
			this.emitBpm();
		},
		setShowBeatLines: (value) => {
			if (typeof value !== "boolean") throw new Error("Expected boolean");
			this.bpmState = { ...this.bpmState, showBeatLines: value };
			this.emitBpm();
		},
		tap: (time = this.audioState.currentTimeMs / 1000) => {
			if (!Number.isFinite(time) || time < 0)
				throw new Error("Invalid tap time");
			this.tapListener?.(time);
		},
		reset: () => {
			this.bpmState = {
				...this.analysisState,
				scale: 1,
				followPlaybackRate: this.bpmState.followPlaybackRate,
				showBeatLines: this.bpmState.showBeatLines,
				tapMode: this.bpmState.tapMode,
			};
			this.emitBpm();
		},
	};

	readonly i18n: TrustedJsHostV0["i18n"] = (() => {
		const host = this;
		return {
			get locale() {
				return host.localeState;
			},
			t: (key, params) => {
				const strings = host.options.strings ?? {};
				return Object.hasOwn(strings, key)
					? formatPluginString(
							localizeText(strings[key], host.localeState),
							params,
						)
					: key;
			},
			onLocaleChanged: (listener) => {
				host.localeListeners.add(listener);
				return { dispose: () => host.localeListeners.delete(listener) };
			},
		} satisfies TrustedJsHostV0["i18n"];
	})();

	readonly commands: TrustedJsHostV0["commands"] = {
		execute: async (id, args) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			return this.executeCommand(id, args);
		},
		register: (input) => {
			this.requireOwnNamespace(input.id, "command");
			return this.commandRegistry.add(input.id, input);
		},
	};

	readonly menus: TrustedJsHostV0["menus"] = {
		register: (input) => {
			this.requireOwnNamespace(input.command, "menu command reference");
			if (input.id !== undefined)
				this.requireOwnNamespace(input.id, "menu contribution");
			const id =
				input.id ?? `${this.pluginId}.menu.${input.menu}.${input.command}`;
			return this.menuRegistry.add(id, { ...input, id });
		},
	};

	readonly titleBarActions: TrustedJsHostV0["titleBarActions"] = {
		registerView: (input) =>
			this.views.registerView({ ...input, kind: "titlebar-group" }),
		register: (input) => {
			this.requireOwnNamespace(
				input.command,
				"title bar action command reference",
			);
			if (input.id !== undefined)
				this.requireOwnNamespace(input.id, "title bar action");
			if (
				this.titleBarRegistry.ids().length >=
				TITLEBAR_ACTIONS_PER_PLUGIN_LIMIT_V0
			)
				throw new Error(
					`Plugin ${this.pluginId} cannot register more than ${TITLEBAR_ACTIONS_PER_PLUGIN_LIMIT_V0} title bar actions`,
				);
			const id = input.id ?? `${this.pluginId}.titlebar.${input.command}`;
			return this.titleBarRegistry.add(id, { ...input, id });
		},
	};

	readonly ui: TrustedJsHostV0["ui"] = {
		openSettings: (viewId) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			this.requireOwnNamespace(viewId, "settings view");
			if (this.viewRegistry.get(viewId)?.kind !== "settings-view")
				throw new Error("Unknown settings view");
			this.openedSettingsView = viewId;
		},
		showForm: async (schema) => {
			const parsed = parseFormSchema(schema);
			if (!parsed.ok) throw new Error("Invalid form schema");
			this.shownForms.push(clone(schema));
			return (await this.options.onShowForm?.(schema)) ?? { submitted: false };
		},
		notify: (params) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			if (!this.options.capabilities?.includes("ui.notify")) {
				if (this.options.development) this.options.onNotificationDropped?.();
				return;
			}
			this.notifications.push(clone(params));
			this.options.onNotify?.(params);
		},
		openView: (viewId) => {
			this.requireOwnNamespace(viewId, "view");
			const view = this.viewRegistry.get(viewId);
			if (view === undefined || view.kind !== "dialog-view")
				throw new Error(
					`Plugin ${this.pluginId} has no dialog-view registered as ${viewId}`,
				);
			this.openViewIds.add(viewId);
		},
		closeView: (viewId) => {
			this.openViewIds.delete(viewId);
		},
	};
	openedSettingsView: string | null = null;
	private notificationHandler?: Parameters<
		TrustedJsHostV0["notificationCenter"]["registerHandler"]
	>[0];
	readonly notificationCenter: TrustedJsHostV0["notificationCenter"] = {
		getSources: () => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			if (this.pluginId !== "builtin.notification-center") throw new Error("Notification delivery is reserved for builtin.notification-center");
			return clone(this.options.notificationSources ?? [{ id: "$app", name: "Application" }]);
		},
		onSourcesChanged: () => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			if (this.pluginId !== "builtin.notification-center") throw new Error("Notification delivery is reserved for builtin.notification-center");
			return { dispose: () => {} };
		},
		registerHandler: (handler) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			if (this.pluginId !== "builtin.notification-center")
				throw new Error(
					"Notification delivery is reserved for builtin.notification-center",
				);
			if (this.notificationHandler)
				throw new Error("A notification provider is already registered");
			this.notificationHandler = handler;
			return {
				dispose: () => {
					if (this.notificationHandler === handler)
						this.notificationHandler = undefined;
				},
			};
		},
	};
	/** Sends an application notice to a scripted notification provider. */
	deliverNotification(
		notice: Parameters<NonNullable<typeof this.notificationHandler>>[0],
	): boolean {
		return this.notificationHandler?.(notice) ?? false;
	}

	readonly storage: TrustedJsHostV0["storage"] = {
		kv: {
			get: async (key) => clone(this.kvStore.get(key) ?? null),
			set: async (key, value) => {
				this.kvStore.set(key, clone(value));
			},
			delete: async (key) => {
				this.kvStore.delete(key);
			},
			keys: async () => [...this.kvStore.keys()].sort(),
		},
	};

	private readonly modelDisposers = new Set<() => Promise<void>>();

	private async modelCall<T>(
		call: () => Promise<HostResult<T>> | undefined,
		onSuccess?: (value: T) => T,
	): Promise<HostResult<T>> {
		const cancelled = (): HostResult<never> => ({
			ok: false,
			error: {
				code: "cancelled",
				message: "Local model: cancelled",
				data: { modelCode: "cancelled" },
			},
		});
		if (this.disposed) return cancelled();
		if (!this.options.capabilities?.includes("models.inference"))
			return {
				ok: false,
				error: {
					code: "permission-denied",
					message: "models.inference required",
				},
			};
		const result = await call();
		if (!result)
			return {
				ok: false,
				error: {
					code: "permission-denied",
					message: "Local model: unsupported-platform",
					data: { modelCode: "unsupported-platform" },
				},
			};
		if (result.ok && onSuccess) {
			const value = onSuccess(result.value);
			return this.disposed ? cancelled() : { ok: true, value };
		}
		return this.disposed ? cancelled() : result;
	}

	private openModel<T extends { dispose(): Promise<void> }>(
		open: () => Promise<HostResult<T>> | undefined,
	): Promise<HostResult<T>> {
		return this.modelCall(open, (session) => {
			const dispose = async () => {
				if (this.modelDisposers.delete(dispose)) await session.dispose();
			};
			this.modelDisposers.add(dispose);
			if (this.disposed) this.releaseModelSessions();
			return { ...session, dispose };
		});
	}

	private releaseModelSessions(): void {
		for (const dispose of this.modelDisposers) {
			void dispose().catch(() => console.warn("Failed to release mock model session"));
		}
	}

	readonly models: TrustedJsHostV0["models"] = {
		getRuntimeInfo: () =>
			this.modelCall(
				async () =>
					this.options.models?.getRuntimeInfo?.() ?? {
						ok: true as const,
						value: {
							available: false,
							supportedFormats: [],
							supportedCapabilities: [],
							providers: [],
							defaultProvider: "auto" as const,
						},
					},
			),
		list: (filter) => this.modelCall(() => this.options.models?.list?.(filter)),
		promptImport: (options) =>
			this.modelCall(() => this.options.models?.promptImport?.(options)),
		openTensorSession: (id, options) =>
			this.openModel(() =>
				this.options.models?.openTensorSession?.(id, options),
			),
		openTextSession: (id, options) =>
			this.openModel(() => this.options.models?.openTextSession?.(id, options)),
		openEmbeddingSession: (id, options) =>
			this.openModel(() =>
				this.options.models?.openEmbeddingSession?.(id, options),
			),
	};

	readonly files: TrustedJsHostV0["files"] = {
		open: async (request = {}) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			if (!this.options.capabilities?.includes("files.local"))
				throw new Error("File access requires files.local");
			const options = typeof request === "string" ? { mode: request } : request;
			if (!options || typeof options !== "object" || Array.isArray(options))
				throw new TypeError("Invalid file open options");
			const { mode = "read", extensions: list = this.options.fileExtensions } = options;
			if (mode !== "read" && mode !== "readwrite")
				throw new TypeError("Invalid file mode");
			let extensions = list === undefined ? undefined : normalizeFileExtensions(list);
			const session = this.fileSession;
			if (extensions?.includes("*.*")) {
				if (this.options.development) {
					const result = await this.options.onShowForm?.({
						title: "文件访问警告",
						description: FILE_EXTENSION_WILDCARD_WARNING,
						fields: [],
					});
					if (!result?.submitted || this.disposed || session !== this.fileSession) return null;
				}
				extensions = undefined;
			}
			const selected = await this.options.onOpenFile?.(mode, extensions);
			if (!selected || this.disposed || session !== this.fileSession)
				return null;
			const name = selected.name.toLowerCase();
			if (extensions && !extensions.some((extension) => name.endsWith(`.${extension}`))) {
				throw new Error("Selected file extension is not allowed");
			}
			let bytes = selected.bytes.slice(0);
			const assertOpen = () => {
				if (this.currentFile !== handle) throw new Error("File is closed");
			};
			const handle: TrustedJsFileV0 = {
				name: selected.name,
				readChunk: async (offset, length) => {
					assertOpen();
					if (
						!Number.isSafeInteger(offset) ||
						offset < 0 ||
						!Number.isInteger(length) ||
						length < 0 ||
						length > 4 * 1024 * 1024
					)
						throw new RangeError("Invalid file chunk range");
					return bytes.slice(offset, offset + length);
				},
				write: async (data) => {
					assertOpen();
					if (mode !== "readwrite") throw new Error("File is read-only");
					if (typeof data === "string")
						bytes = new TextEncoder().encode(data).buffer;
					else if (data instanceof ArrayBuffer) bytes = data.slice(0);
					else throw new TypeError("Invalid file data");
				},
				close: async () => {
					if (this.currentFile === handle) this.currentFile = undefined;
				},
			};
			this.currentFile = handle;
			return handle;
		},
	};

	get github(): TrustedJsHostV0["github"] {
		if (this.disposed) throw new Error("Plugin host is disposed");
		if (this.pluginId !== "github.auth")
			throw new Error("Use the github.auth provider commands");
		return (
			this.options.github ?? {
				authenticate: async () => ({ status: "network-error" }),
				getIdentity: async () => ({ status: "missing-token" }),
				logout: () => {},
				post: async () => ({
					ok: false,
					error: {
						code: "network-unavailable",
						message: "No GitHub transport scripted",
					},
				}),
			}
		);
	}

	readonly network: TrustedJsHostV0["network"] = {
		isOffline: () => this.offlineState,
		download: async (request, options) => {
			const parsed = parseHttpRequest(request);
			const issues = parsed.ok ? [] : [...parsed.issues];
			if (
				parsed.ok &&
				((parsed.value.method ?? "GET") !== "GET" ||
					parsed.value.body !== undefined)
			)
				issues.push({
					path: "/method",
					message: "download is a GET without body",
				});
			if (!parsed.ok || issues.length > 0)
				return {
					ok: false,
					error: {
						code: "invalid-params",
						message: issues
							.map((issue) => `${issue.path || "/"}: ${issue.message}`)
							.join("; "),
					},
				};
			this.requests.push(clone(parsed.value));
			const unavailable = (message: string): HostResult<never> => ({
				ok: false,
				error: { code: "network-unavailable", message },
			});
			if (this.offlineState)
				return unavailable("the host offline switch is on");
			if (this.options.onDownload === undefined)
				return unavailable(
					"no download transport is scripted for this mock host",
				);
			try {
				const { body, ...meta } = await this.options.onDownload(parsed.value);
				if (body.byteLength > HTTP_DOWNLOAD_MAX_BYTES_V0)
					return {
						ok: false,
						error: { code: "payload-too-large", message: "response too large" },
					};
				options?.onProgress?.(body.byteLength, body.byteLength);
				return { ok: true, value: { ...clone(meta), body: body.slice(0) } };
			} catch (error) {
				return unavailable(
					String(error instanceof Error ? error.message : error),
				);
			}
		},
		request: async (request) => {
			const parsed = parseHttpRequest(request);
			if (!parsed.ok)
				return {
					ok: false,
					error: {
						code: "invalid-params",
						message: parsed.issues
							.map((issue) => `${issue.path || "/"}: ${issue.message}`)
							.join("; "),
					},
				};
			this.requests.push(clone(parsed.value));
			if (this.offlineState)
				return {
					ok: false,
					error: {
						code: "network-unavailable",
						message: "the host offline switch is on",
					},
				};
			if (this.options.onRequest === undefined)
				return {
					ok: false,
					error: {
						code: "network-unavailable",
						message: "no transport is scripted for this mock host",
					},
				};
			try {
				return {
					ok: true,
					value: clone(await this.options.onRequest(parsed.value)),
				};
			} catch (error) {
				return {
					ok: false,
					error: {
						code: "network-unavailable",
						message: String(error instanceof Error ? error.message : error),
					},
				};
			}
		},
	};

	readonly formats: TrustedJsHostV0["formats"] = {
		enableLocalizedTtml: () => ({ dispose() {} }),
		register: (provider) => {
			this.requireOwnNamespace(provider.formatId, "format provider");
			if (provider.extensions.length === 0)
				throw new Error(
					`Format ${provider.formatId} must declare at least one extension`,
				);
			if (!provider.importer && !provider.exporter)
				throw new Error(
					`Format ${provider.formatId} must provide an importer or an exporter`,
				);
			return this.formatRegistry.add(provider.formatId, provider);
		},
	};

	readonly views: TrustedJsHostV0["views"] = {
		Preview: () => null,
		registerMode: (input) => this.modeRegistry.add(input.modeId, input),
		registerRibbonBar: (viewId) => ({
			viewId,
			register: (input) => {
				if (this.disposed) throw new Error("Plugin host is disposed");
				this.requireOwnNamespace(input.id, "ribbon contribution");
				return this.viewRegistry.add(input.id, {
					...input,
					kind: `${viewId}-ribbon`,
				});
			},
		}),
		registerView: (input) => {
			if (this.disposed) throw new Error("Plugin host is disposed");
			this.requireOwnNamespace(input.id, "trusted view");
			if (
				input.kind === "settings-view" &&
				input.settingsPlacement === "root" &&
				this.pluginId !== "builtin.notification-center"
			)
				throw new Error(
					"Only builtin.notification-center can register a root settings view",
				);
			const registration = this.viewRegistry.add(input.id, input);
			return {
				dispose: () => {
					registration.dispose();
					this.openViewIds.delete(input.id);
				},
			};
		},
	};

	// ---- test-side surface -------------------------------------------------

	/** Runs a registered command exactly as the host command palette would. */
	async executeCommand(commandId: string, args?: JsonValue): Promise<unknown> {
		const command = this.commandRegistry.get(commandId);
		if (!command) throw new Error(`Command ${commandId} is not registered`);
		return command.handler(args);
	}

	getCommandIds(): string[] {
		return this.commandRegistry.ids();
	}

	getMenus(location?: MenuLocation): (MenuItemContribution & { id: string })[] {
		return this.menuRegistry
			.values()
			.filter((menu) => location === undefined || menu.menu === location);
	}

	getTitleBarActions(): (TitleBarActionContribution & { id: string })[] {
		return this.titleBarRegistry.values();
	}

	getFormatProviders(): TrustedJsFormatProviderV0[] {
		return this.formatRegistry.values();
	}

	getModes(): TrustedJsModeV0[] {
		return this.modeRegistry.values();
	}

	getViews(): TrustedJsTrustedViewV0[] {
		return this.viewRegistry.values();
	}

	/** Ids of dialog views currently open through `ui.openView`. */
	getOpenViewIds(): string[] {
		return [...this.openViewIds].sort();
	}

	getRevision(): number {
		return this.snapshot.revision;
	}

	setSelection(selection: PluginSelectionV0): void {
		this.selectionState = clone(selection);
		for (const listener of [...this.selectionListeners])
			listener(clone(this.selectionState));
	}

	setProjectInfo(info: TrustedJsProjectInfoV0): void {
		if (info.projectId !== this.projectInfo.projectId) {
			this.currentFile = undefined;
			this.fileSession++;
		}
		this.projectInfo = clone(info);
	}

	/** Flips the host offline switch; requests fail fast while it is on. */
	setOffline(offline: boolean): void {
		this.offlineState = offline;
	}

	/** Switches the host UI locale and notifies `i18n.onLocaleChanged`. */
	setLocale(locale: string): void {
		if (locale === this.localeState) return;
		this.localeState = locale;
		for (const listener of [...this.localeListeners]) listener(locale);
	}

	/** Reverts the last committed edit as one record (host undo semantics). */
	undo(): boolean {
		const previous = this.undoStack.pop();
		if (!previous) return false;
		const before = this.snapshot;
		this.snapshot = previous;
		this.snapshot.revision = before.revision + 1;
		this.emitChanged(before, this.snapshot, "user");
		return true;
	}

	canUndo(): boolean {
		return this.undoStack.length > 0;
	}

	/** Simulates the host disposing the plugin scope: every registration goes. */
	dispose(): void {
		this.notificationHandler = undefined;
		this.disposed = true;
		this.releaseModelSessions();
		this.currentFile = undefined;
		this.commandRegistry.clear();
		this.menuRegistry.clear();
		this.titleBarRegistry.clear();
		this.formatRegistry.clear();
		this.modeRegistry.clear();
		this.viewRegistry.clear();
		this.romanizationPredictors.length = 0;
		this.openViewIds.clear();
		this.changeListeners.clear();
		this.selectionListeners.clear();
		this.localeListeners.clear();
		this.audioListeners.clear();
		this.audioProviders.clear();
		this.audioProcessors.clear();
		this.bpmListeners.clear();
		this.tapListener = undefined;
	}

	// ---- internals ---------------------------------------------------------

	private applyEdit(
		ops: readonly DocumentOpV0[],
		label: string,
		options?: TrustedJsApplyEditOptionsV0,
	) {
		const expected = options?.expectedRevision ?? -1;
		if (expected !== -1 && expected !== this.snapshot.revision)
			return {
				ok: false as const,
				error: {
					code: "revision-conflict" as const,
					message: `expected ${expected}, actual ${this.snapshot.revision}`,
				},
			};
		const previous = clone(this.snapshot);
		const failure = applyDocumentOpsV0(this.snapshot, ops, {
			nextId: (kind) => {
				this.idSequence += 1;
				return `mock-${kind}-${this.idSequence}`;
			},
		});
		if (failure !== undefined) {
			this.snapshot = previous;
			return {
				ok: false as const,
				error: { code: "not-found" as const, message: failure },
			};
		}
		this.undoStack.push(previous);
		this.snapshot.revision += 1;
		this.edits.push({
			label,
			appliedOps: ops.length,
			revision: this.snapshot.revision,
		});
		this.emitChanged(previous, this.snapshot, "plugin");
		return {
			ok: true as const,
			value: { revision: this.snapshot.revision, appliedOps: ops.length },
		};
	}

	private emitChanged(
		before: PluginDocumentV0,
		after: PluginDocumentV0,
		source: DocumentChangedEventV0["source"],
	): void {
		const event: DocumentChangedEventV0 = {
			revision: after.revision,
			source,
			changedLineIds: diffIds(before.lines, after.lines),
			changedWordIds: diffIds(
				before.lines.flatMap((line) => line.words),
				after.lines.flatMap((line) => line.words),
			),
			...(source === "plugin" ? { sourcePluginId: this.pluginId } : {}),
		};
		for (const listener of [...this.changeListeners]) listener(event);
	}
}
