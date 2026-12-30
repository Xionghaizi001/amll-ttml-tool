import type { TrustedJsModelsV0 } from "./models";
import type {
	ApplyEditResult,
	DocumentOpV0,
	EditSource,
	EnablementExpr,
	FormResultV0,
	FormSchemaV0,
	HostResult,
	HttpBinaryResponseV0,
	HttpRequestV0,
	HttpResponseV0,
	JsonValue,
	LocalizedText,
	MenuItemContribution,
	NewLineV0,
	NotifyParams,
	PluginDocumentV0,
	PluginLineV0,
	PluginMetadataEntryV0,
	PluginSelectionV0,
	PluginWordV0,
	PluginWordPatchV0,
	PluginRubySegmentV0,
	TitleBarActionContribution,
} from "@amll-ttml-tool/plugin-api";
import type {
	ComponentRef,
	ComponentType,
	PointerEvent,
	ReactElement,
	RefObject,
	ReactNode,
	MouseEventHandler,
} from "react";

/**
 * Trusted-js runtime SDK (v0). A trusted-js plugin is application-grade code
 * by admission, but everything it touches goes through this surface: the
 * document uses the public `PluginDocumentV0` projection,
 * edits are `DocumentOpV0` batches committed as one host transaction, and
 * every registration is namespaced under the plugin id and disposed with the
 * plugin. Nothing here names a host-internal type: the SDK compiles without
 * the host source tree, and a host refactor cannot break a store artifact.
 */
export const TRUSTED_JS_SDK_VERSION = 0 as const;

export interface DisposableV0 {
	dispose(): void;
}

/** Document change notification delivered to `document.onChanged` listeners. */
export interface DocumentChangedEventV0 {
	revision: number;
	source: EditSource;
	changedLineIds: string[];
	changedWordIds: string[];
	/** Set when the transaction was committed by a plugin (possibly this one). */
	sourcePluginId?: string;
}

export interface TrustedJsApplyEditOptionsV0 {
	/**
	 * Revision the ops were computed against. When set, the host rejects the
	 * edit with `revision-conflict` if the document moved on (an awaited form
	 * is the typical gap). Omit to apply against whatever is current.
	 */
	expectedRevision?: number;
}

export interface TrustedJsDocumentV0 {
	/** Stable v0 projection (ruby included); internal host fields are absent. */
	readSnapshot(): PluginDocumentV0;
	/** Current document revision; increments once per transaction. */
	readonly revision: number;
	/**
	 * Commits one batch of ops as a single transaction: one revision, one
	 * undo record, labeled plugin provenance. Fields the projection does not
	 * carry survive untouched because ops patch by id.
	 * Returns `cancelled` after the plugin host is disposed.
	 */
	applyEdit(
		ops: readonly DocumentOpV0[],
		label: string,
		options?: TrustedJsApplyEditOptionsV0,
	): HostResult<ApplyEditResult>;
	onChanged(listener: (event: DocumentChangedEventV0) => void): DisposableV0;
}

export interface TrustedJsSelectionV0 {
	/** Currently selected line and word ids. */
	get(): PluginSelectionV0;
	/** Fires after every selection change with the new selection. */
	onChanged(listener: (selection: PluginSelectionV0) => void): DisposableV0;
}

/** Read-only identity of the open project (host-owned; plugins cannot set it). */
export interface TrustedJsProjectInfoV0 {
	/** Stable id for this editing session's project (history/autosave key). */
	projectId: string;
	/** File name the host would save to right now, extension included. */
	fileName: string;
}

/** Document a plugin hands to `project.importDocument`. */
export interface TrustedJsImportDocumentV0 {
	lines: NewLineV0[];
	metadata: PluginMetadataEntryV0[];
}

export interface TrustedJsProjectV0 {
	getInfo(): TrustedJsProjectInfoV0;
	/**
	 * Replaces the open document the way File → Open does: asks before
	 * discarding unsaved changes, commits one undoable transaction, then
	 * assigns import identity (project id, default author metadata, save file
	 * name) and clears the selection. Resolves `cancelled` when the user keeps
	 * the current document or the plugin host is disposed.
	 */
	importDocument(
		document: TrustedJsImportDocumentV0,
		label: string,
	): Promise<HostResult<{ revision: number }>>;
}

export type TrustedJsAudioEngineStateV0 =
	| "idle"
	| "loading"
	| "ready"
	| "playing"
	| "paused"
	| "error";

export interface TrustedJsAudioStateV0 {
	engineState: TrustedJsAudioEngineStateV0;
	loaded: boolean;
	durationMs: number;
	currentTimeMs: number;
	playbackRate: number;
}

/** Audio bytes a plugin hands to `audio.load`. */
export interface TrustedJsAudioFileV0 {
	/** File name with an audio extension (e.g. `song.flac`); shown in the host UI. */
	name: string;
	data: ArrayBuffer;
	/** MIME type; defaults to the one implied by the extension. */
	type?: string;
}

/** A normalized audio source accepted by the audio fetch center. */
export type TrustedJsAudioSourceV0 =
	| { kind: "platform-track"; platformId: string; trackId: string }
	| { kind: "link"; url: string };

export type TrustedJsAudioQualityV0 =
	| "省流"
	| "标准"
	| "高质量"
	| "无损"
	| "Hi-Res";

export type TrustedJsAudioOptionV0 =
	| {
			id: string;
			label: string;
			type: "boolean";
			defaultValue: boolean;
	  }
	| {
			id: string;
			label: string;
			type: "select";
			defaultValue: string;
			choices: Array<{ value: string; label: string }>;
	  };

export type TrustedJsAudioProviderOptionV0 = TrustedJsAudioOptionV0;

export type TrustedJsAudioFetchErrorCategoryV0 =
	| "unsupported-source"
	| "not-found"
	| "unavailable"
	| "network"
	| "rate-limited"
	| "authentication-required"
	| "invalid-audio"
	| "cancelled"
	| "provider-error";

export type TrustedJsAudioFetchResultV0 =
	| {
			ok: true;
			file: TrustedJsAudioFileV0;
			source: TrustedJsAudioSourceV0;
			providerId: string;
			attribution?: string;
	  }
	| {
			ok: false;
			error: {
				category: TrustedJsAudioFetchErrorCategoryV0;
				message: string;
				providerId?: string;
				retryable: boolean;
			};
	  };

export interface TrustedJsAudioFetchRequestV0 {
	source: TrustedJsAudioSourceV0;
	signal?: AbortSignal;
	providerId?: string;
	/** Overrides the host quality for this request only. */
	quality?: TrustedJsAudioQualityV0;
	/** Partial overrides for declared provider options. */
	options?: Record<string, boolean | string>;
}

export interface TrustedJsAudioAcquireRequestV0 extends TrustedJsAudioFetchRequestV0 {
	/** Defaults to fetch only. Loading always requires an explicit step. */
	steps?: readonly ["fetch"] | readonly ["fetch", "load"]
		| readonly ["fetch", "process"] | readonly ["fetch", "process", "load"];
	/** Ordered processor IDs for the explicit process step. Omit for host defaults, [] to bypass. */
	route?: readonly string[];
}

type AudioAcquiredSteps = ["fetch", ...{ processorId: string }[]];

export type TrustedJsAudioAcquireResultV0 =
	| (Extract<TrustedJsAudioFetchResultV0, { ok: true }> & {
			completedSteps: AudioAcquiredSteps | [...AudioAcquiredSteps, "load"];
	  })
	| (Extract<TrustedJsAudioFetchResultV0, { ok: false }> & {
			failedStep: "fetch";
			completedSteps: [];
	  })
	| (Extract<TrustedJsAudioProcessorResultV0, { ok: false }> & {
			failedStep: "process";
			processorId: string;
			completedSteps: AudioAcquiredSteps;
	  })
	| (Extract<HostResult<null>, { ok: false }> & {
			failedStep: "load";
			completedSteps: AudioAcquiredSteps;
	  })
	| {
			ok: false;
			failedStep: "steps";
			completedSteps: [];
			error: { code: "invalid-params"; message: string };
	  };

export interface TrustedJsAudioProviderFetchInputV0 {
	source: TrustedJsAudioSourceV0;
	/** Undefined when the provider should choose its own default. */
	quality?: TrustedJsAudioQualityV0;
	options: Record<string, boolean | string>;
	signal: AbortSignal;
}

export interface TrustedJsAudioProviderV0 {
	providerId: string;
	name: string;
	/** Higher values run first unless overridden by host preferences. Defaults to 0. */
	priority?: number;
	supports: {
		platformIds?: string[];
		links?: Array<{ host: string; pathPrefix?: string }>;
		quality: TrustedJsAudioQualityV0[];
	};
	options?: TrustedJsAudioProviderOptionV0[];
	fetch(input: TrustedJsAudioProviderFetchInputV0): Promise<TrustedJsAudioFetchResultV0>;
}

/** Encoded audio supplied by the caller or streamed from the host session. */
export type TrustedJsAudioProcessorInputV0 = (
	| { kind: "file"; file: TrustedJsAudioFileV0 }
	| {
			kind: "host-stream";
			name: string;
			type?: string;
			stream: ReadableStream<Uint8Array>;
	  }
) & {
	source?: TrustedJsAudioSourceV0;
	providerId?: string;
	/** Resolved values keyed by declared option ID. */
	options: Record<string, boolean | string>;
	signal: AbortSignal;
};

export type TrustedJsAudioProcessorResultV0 =
	| {
			ok: true;
			/** Complete encoded audio ready for audio.load or the next processor. */
			file: TrustedJsAudioFileV0;
			metadata?: Record<string, unknown>;
	  }
	| {
			ok: false;
			error: {
				category: "unsupported-input" | "invalid-options" | "invalid-audio"
					| "cancelled" | "processor-error";
				message: string;
				retryable: boolean;
			};
	  };

export interface TrustedJsAudioProcessorV0 {
	processorId: string;
	name: string;
	supports: {
		/** Lowercase extensions without a leading dot. */
		inputExtensions: readonly [string, ...string[]];
		outputExtensions: readonly [string, ...string[]];
	};
	options?: TrustedJsAudioOptionV0[];
	process(input: TrustedJsAudioProcessorInputV0): Promise<TrustedJsAudioProcessorResultV0>;
}

export function validateAudioProcessor(processor: TrustedJsAudioProcessorV0): void {
	const hasText = (value: unknown) => typeof value === "string" && value.trim().length > 0;
	const validExtensions = (values: unknown) =>
		Array.isArray(values) && values.length > 0 &&
		values.every((value) => typeof value === "string" && /^[a-z0-9]+$/.test(value));
	if (!hasText(processor?.processorId) || !hasText(processor.name) ||
		!validExtensions(processor.supports?.inputExtensions) ||
		!validExtensions(processor.supports?.outputExtensions) ||
		typeof processor.process !== "function" ||
		(processor.options !== undefined && !Array.isArray(processor.options)))
		throw new Error("Invalid audio processor declaration");

	const ids = new Set<string>();
	for (const option of processor.options ?? []) {
		if (!hasText(option?.id) || ids.has(option.id) || !hasText(option.label))
			throw new Error("Invalid or duplicate audio processor option");
		ids.add(option.id);
		if (option.type === "boolean" && typeof option.defaultValue === "boolean") continue;
		if (option.type === "select" && Array.isArray(option.choices) &&
			option.choices.every((choice) => typeof choice?.value === "string" && hasText(choice.label)) &&
			option.choices.some((choice) => choice.value === option.defaultValue)) continue;
		throw new Error(`Invalid audio processor option: ${option.id}`);
	}
}

/** Validate once per request and route only by the declared source capabilities. */
export function resolveAudioSource(input: TrustedJsAudioSourceV0) {
	if (input?.kind === "platform-track") {
		const { platformId, trackId } = input;
		if (typeof platformId !== "string" || typeof trackId !== "string" || !trackId.trim())
			return;
		const id = platformId.trim().toLowerCase();
		const labels = id.split(".");
		if (labels.length < 2 || !labels.every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)))
			return;
		return {
			source: { kind: input.kind, platformId: id, trackId } as const,
			matches: ({ supports }: TrustedJsAudioProviderV0) =>
				supports.platformIds?.includes(id) ?? false,
		};
	}
	if (input?.kind !== "link" || typeof input.url !== "string") return;
	const raw = input.url.trim();
	if (!/^https:\/\/[^/\\\s]/i.test(raw)) return;
	try {
		const url = new URL(raw);
		if (url.username || url.password) return;
		return {
			source: { kind: input.kind, url: url.href } as const,
			matches: ({ supports }: TrustedJsAudioProviderV0) =>
				supports.links?.some(({ host, pathPrefix }) =>
					typeof host === "string" && host.toLowerCase() === url.host &&
					url.pathname.startsWith(pathPrefix ?? ""),
				) ?? false,
		};
	} catch {
		return;
	}
}

/** Stop waiting on cancellation even when a provider cannot interrupt its work. */
export async function fetchAudioFromProvider(
	provider: TrustedJsAudioProviderV0,
	input: TrustedJsAudioProviderFetchInputV0,
): Promise<TrustedJsAudioFetchResultV0> {
	const { signal } = input;
	const cancelled: TrustedJsAudioFetchResultV0 = {
		ok: false, error: { category: "cancelled", message: "audio fetch cancelled", retryable: false },
	};
	if (signal.aborted) return cancelled;
	const abort = Promise.withResolvers<TrustedJsAudioFetchResultV0>();
	const onAbort = () => abort.resolve(cancelled);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const result = await Promise.race([provider.fetch(input), abort.promise]);
		return signal.aborted ? cancelled : result;
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

export function resolveAudioProviderOptions(
	provider: Pick<TrustedJsAudioProviderV0, "options">,
	overrides?: TrustedJsAudioFetchRequestV0["options"],
	saved?: TrustedJsAudioFetchRequestV0["options"],
): TrustedJsAudioProviderFetchInputV0["options"] {
	return Object.fromEntries((provider.options ?? []).map((option) => {
		for (const value of [overrides?.[option.id], saved?.[option.id]]) {
			if (value === undefined) continue;
			if (option.type === "boolean" ? typeof value === "boolean"
				: option.choices.some((choice) => choice.value === value))
				return [option.id, value];
		}
		return [option.id, option.defaultValue];
	}));
}

export interface TrustedJsAudioTrackOptionsV0 {
	/** Unique track identifier (must not be `"main"`). */
	trackId: string;
	/** Display name shown in the host audio mixer panel. */
	name: string;
	/** Initial track volume in `[0, 1]`. Defaults to `1`. */
	volume?: number;
}

export interface TrustedJsAudioTrackStateV0 {
	id: string;
	name: string;
	volume: number;
	loaded: boolean;
	durationMs: number;
}

export interface TrustedJsAudioTrackSpectrogramOptionsV0 {
	/** Display name shown on the spectrogram overlay toggle button. Defaults to the track's current name. */
	name?: string;
	/** Optional audio file to analyze. Defaults to the audio file loaded into this track. */
	file?: TrustedJsAudioFileV0;
}

export interface TrustedJsAudioTrackHandleV0 extends DisposableV0 {
	readonly id: string;
	getState(): TrustedJsAudioTrackStateV0;
	setName(name: string): void;
	setVolume(volume: number): void;
	load(file: TrustedJsAudioFileV0): Promise<HostResult<null>>;
	/** Generates a spectrogram overlay for this track in the host spectrogram view. */
	generateSpectrogram?(
		options?: TrustedJsAudioTrackSpectrogramOptionsV0,
	): Promise<HostResult<null>>;
}

export interface TrustedJsAudioV0 {
	getState(): TrustedJsAudioStateV0;
	onChanged(listener: (state: TrustedJsAudioStateV0) => void): DisposableV0;
	/** Register a source provider until the returned handle is disposed. */
	registerProvider(provider: TrustedJsAudioProviderV0): DisposableV0;
	/** Register without running. Disposed on handle release or plugin unload. */
	registerProcessor(processor: TrustedJsAudioProcessorV0): DisposableV0;
	/** Register a named audio track routed through the host mixer. */
	registerTrack?(options: TrustedJsAudioTrackOptionsV0): TrustedJsAudioTrackHandleV0;
	/** Read-only snapshot of all currently registered audio tracks. */
	getTracks?(): TrustedJsAudioTrackStateV0[];
	/** Fetch audio through the host's provider selection and fallback policy. */
	fetch(request: TrustedJsAudioFetchRequestV0): Promise<TrustedJsAudioFetchResultV0>;
	acquire?(request: TrustedJsAudioAcquireRequestV0): Promise<TrustedJsAudioAcquireResultV0>;
	/**
	 * Replaces the loaded audio the way opening an audio file does, including
	 * the host merging the file's tags into document metadata. Resolves after
	 * decoding: `invalid-params` for a non-audio name or empty data,
	 * `internal` when decoding fails, `cancelled` after the plugin unloads.
	 */
	load(file: TrustedJsAudioFileV0): Promise<HostResult<null>>;
}

export type TrustedJsBpmStateV0 = { tapMode?: TrustedJsTapModeV0 } & (
	| {
			status: "idle" | "analyzing";
			scale: number;
			followPlaybackRate: boolean;
			showBeatLines: boolean;
	  }
	| {
			status: "completed";
			bpm: number;
			baseBpm: number;
			anchorTick: number;
			confidence: number;
			ticks: number[];
			calculationTimeMs: number;
			scale: number;
			followPlaybackRate: boolean;
			showBeatLines: boolean;
	  }
	| {
			status: "error";
			error: string;
			scale: number;
			followPlaybackRate: boolean;
			showBeatLines: boolean;
	  }
);

/** Seconds on the analysis timeline; no host-internal WASM type. */
export interface TrustedJsBeatResultV0 {
	bpm: number;
	baseBpm: number;
	anchorTick: number;
	confidence: number;
	ticks: number[];
}
export type TrustedJsTapModeV0 = "off" | "key" | "spectrogram";
export interface TrustedJsBpmV0 {
	/** Owns the host BPM display and input bridge until disposed. Only one provider at a time. */
	connect(
		sidebarViewId: string,
		onTap: (timeSeconds: number) => void,
	): DisposableV0;
	setTapMode(mode: TrustedJsTapModeV0): void;
	getTapKeyLabel(): string;
	applyCalibration(result: TrustedJsBeatResultV0): void;
	getState(): TrustedJsBpmStateV0;
	onChanged(listener: (state: TrustedJsBpmStateV0) => void): DisposableV0;
	setScale(scale: number): void;
	setFollowPlaybackRate(value: boolean): void;
	setShowBeatLines(value: boolean): void;
	tap(timeSeconds?: number): void;
	reset(): void;
}

export interface TrustedJsCommandRegistrationV0 {
	/** Must be prefixed with `<pluginId>.`. */
	id: string;
	title?: LocalizedText;
	category?: LocalizedText;
	/** Enablement expression (same grammar as manifest `when` clauses); fails closed. */
	enablement?: EnablementExpr;
	handler(args?: JsonValue): unknown | Promise<unknown>;
}

export interface TrustedJsCommandsV0 {
	/** Calls a registered command; rejects when its provider is disabled or absent. */
	execute(id: string, args?: JsonValue): Promise<unknown>;
	register(input: TrustedJsCommandRegistrationV0): DisposableV0;
}

export interface TrustedJsMenusV0 {
	/**
	 * The command and optional id must live in the plugin namespace.
	 * Keep audio.fetch/acquire/load commands internal. Expose sources via audio.registerProvider.
	 */
	register(input: MenuItemContribution & { id?: string }): DisposableV0;
}

export interface TrustedJsTitleBarActionsV0 {
	/** Declarative title bar action; the host caps the count per plugin. */
	register(input: TitleBarActionContribution): DisposableV0;
	/** Mounts a React view in a fixed title bar slot; removed on unload. */
	registerView(input: {
		id: string;
		title: LocalizedText;
		view: TrustedJsViewV0;
		slot?: "before-title" | "after-title";
		order?: number;
	}): DisposableV0;
}

/** Session-only notice delivered to the notification-center provider. */
export interface TrustedJsNotificationV0
	extends Pick<NotifyParams, "progress" | "persistent" | "clearOnComplete"> {
	level: NotifyParams["level"];
	content: ReactNode | (() => ReactNode);
	detail?: string;
	/** Host-assigned source ID: "$app" for the application or the sending plugin ID. */
	source: string;
	onClick?: MouseEventHandler;
	/** Host-scoped identity of a notification that can be replaced. */
	key?: string;
	actions?: readonly {
		label: string;
		icon?: string;
		run(): Promise<unknown>;
	}[];
}

export interface TrustedJsNotificationsV0 {
	/** Managed sources: the application and plugins declaring ui.notify. Provider-only. */
	getSources(): { id: string; name: string }[];
	onSourcesChanged(listener: () => void): DisposableV0;
	/** Reserved for builtin.notification-center. Return true to suppress the default popup. */
	registerHandler(
		handler: (notice: TrustedJsNotificationV0) => boolean,
	): DisposableV0;
}

export interface TrustedJsUiV0 {
	/** Renders a declarative form; unloading the plugin resolves with `{ submitted: false }`. */
	showForm(schema: FormSchemaV0): Promise<FormResultV0>;
	/** Requires manifest capability `ui.notify`; otherwise dropped (development plugins get a dialog). */
	notify(params: NotifyParams): void;
	/**
	 * Opens one of this plugin's registered `dialog-view` trusted views as a
	 * host-owned modal. Throws for ids outside the plugin namespace or views
	 * the plugin has not registered; opening an already open view is a no-op.
	 */
	openView(viewId: string): void;
	/** Closes a view opened with `openView`; unknown or closed ids are ignored. */
	closeView(viewId: string): void;
	/** Opens this plugin's registered settings-view in its configured settings location. */
	openSettings(viewId: string): void;
}

/**
 * Anonymous HTTP (`network.http`). `request` buffers UTF-8 text bodies;
 * `download` buffers bytes for binary GETs. Retries stay host-internal.
 * The host validates every request with
 * `parseHttpRequest` (https-only URL policy, reserved headers, body cap),
 * attaches no credentials, and refuses everything while the user's offline
 * switch is on (`network-unavailable`). Transport failures map to the same
 * code; HTTP error statuses come back as a normal response with `ok: false`.
 */
export interface TrustedJsNetworkDownloadOptionsV0 {
	/** Called as bytes arrive; `totalBytes` is undefined without Content-Length. */
	onProgress?(receivedBytes: number, totalBytes: number | undefined): void;
}

export interface TrustedJsNetworkV0 {
	request(request: HttpRequestV0): Promise<HostResult<HttpResponseV0>>;
	/**
	 * Sends a plugin-supplied Authorization value to an exact HTTPS hostname
	 * declared in networkDomains. Requires network.http and refuses redirects.
	 * Host account credentials and browser cookies are never attached.
	 */
	requestWithAuthorization?(
		request: HttpRequestV0,
		authorization: string,
	): Promise<HostResult<HttpResponseV0>>;
	/**
	 * Binary GET under the same URL/header policy and offline switch as
	 * `request`, buffered up to `HTTP_DOWNLOAD_MAX_BYTES_V0`
	 * (`payload-too-large` beyond). `method` and `body` are rejected.
	 */
	download(
		request: HttpRequestV0,
		options?: TrustedJsNetworkDownloadOptionsV0,
	): Promise<HostResult<HttpBinaryResponseV0>>;
	/** True while the host offline switch is on; requests fail fast then. */
	isOffline(): boolean;
}

/** Access to one file selected by the user. */
export interface TrustedJsFileV0 {
	/** Basename of the selected file. */
	readonly name: string;
	/** Reads up to 4 MiB from a byte offset. Returns a short or empty buffer at EOF. */
	readChunk(offset: number, length: number): Promise<ArrayBuffer>;
	/** Atomically replaces the contents with UTF-8 text or bytes. Requires readwrite mode. */
	write(data: string | ArrayBuffer): Promise<void>;
	/** Releases the file. Repeated calls are safe. */
	close(): Promise<void>;
}

export interface TrustedJsFileOpenOptionsV0 {
	mode?: "read" | "readwrite";
	/** Replaces the manifest's fileExtensions for this request. `*.*` allows any suffix. */
	extensions?: readonly string[];
}

export interface TrustedJsFilesV0 {
	/**
	 * Requires `files.local`. Call from a user action. Cancellation returns null.
	 * Access ends on close, successful reselection, document replacement, page
	 * reload or plugin unload. Web write access requires File System Access support.
	 */
	open(
		modeOrOptions?: "read" | "readwrite" | TrustedJsFileOpenOptionsV0,
	): Promise<TrustedJsFileV0 | null>;
}

/** GitHub account projection; never includes credentials. */
export type GithubIdentityV0 =
	| { status: "ok"; profile: { login: string; id: number } }
	| {
			status:
				| "missing-token"
				| "invalid-token"
				| "user-missing"
				| "network-error"
				| "cancelled";
	  }
	| { status: "user-error"; code: number };

/** Host credential bridge reserved for the external `github.auth` provider.
 * Consumers use its github.auth.getIdentity / github.auth.post commands.
 */
export interface TrustedJsGithubV0 {
	/** Validates before replacing the host's saved PAT. Storage errors reject. */
	authenticate(token: string): Promise<GithubIdentityV0>;
	getIdentity(): Promise<GithubIdentityV0>;
	logout(): void;
	/** JSON POST to a relative api.github.com path; no redirects or automatic retries. */
	post(path: string, body: JsonValue): Promise<HostResult<HttpResponseV0>>;
}

/** Per-plugin isolated key-value store (the `amll-plugin-kv` namespace). */
export interface TrustedJsKvV0 {
	get(key: string): Promise<JsonValue | null>;
	set(key: string, value: JsonValue): Promise<void>;
	delete(key: string): Promise<void>;
	keys(): Promise<string[]>;
}

export interface TrustedJsStorageV0 {
	kv: TrustedJsKvV0;
}

export interface TrustedJsFormatImportInputV0 {
	text: string;
	/** Original file name (with extension), for diagnostics only. */
	fileName: string;
}

/** Lines and metadata of an imported document; the host assigns every id. */
export interface TrustedJsFormatImportResultV0 {
	lines: NewLineV0[];
	metadata: PluginMetadataEntryV0[];
}

export interface TrustedJsFormatExportInputV0 {
	document: { lines: PluginLineV0[]; metadata: PluginMetadataEntryV0[] };
	/** Target file name, for diagnostics only. */
	fileName: string;
}

/**
 * A lyric format provider: pure text <-> projection conversion. File picking,
 * dirty confirmation, filename derivation and the import transaction are host
 * concerns. Registered into the same provider registry as builtin formats.
 */
export interface TrustedJsFormatProviderV0 {
	/** Must be prefixed with `<pluginId>.`. */
	formatId: string;
	title: LocalizedText;
	/** Lowercase extensions without the dot; the first is the export extension. */
	extensions: string[];
	mimeType?: string;
	order?: number;
	importer?(
		input: TrustedJsFormatImportInputV0,
	): TrustedJsFormatImportResultV0 | Promise<TrustedJsFormatImportResultV0>;
	exporter?(input: TrustedJsFormatExportInputV0): string | Promise<string>;
}

export interface TrustedJsFormatsV0 {
	register(provider: TrustedJsFormatProviderV0): DisposableV0;
	/** Include all localized lyric tracks in native TTML output while this registration lives. */
	enableLocalizedTtml(): DisposableV0;
}

/**
 * The plugin's own string table (`contributes.strings`), resolved against
 * the host UI locale with base-language then `default` fallback. Language
 * pack plugins may replace entries through `/strings/<key>` overrides; text
 * hard-coded in plugin code is outside their reach.
 */
export interface TrustedJsI18nV0 {
	/** Current host UI locale (BCP-47, e.g. `zh-CN`). */
	readonly locale: string;
	/**
	 * Looks up `key` and substitutes `{name}` placeholders from `params`.
	 * An unknown key returns the key itself, so a missing entry stays visible.
	 */
	t(key: string, params?: Readonly<Record<string, string | number>>): string;
	/** Fires after the host locale changes; re-read `t` for new text. */
	onLocaleChanged(listener: (locale: string) => void): DisposableV0;
}

/** Host views are React components rendered by the application. */
export type TrustedJsViewV0 = ComponentType;

export interface TrustedJsRibbonBarItemV0 {
	/** Must be prefixed with `<pluginId>.`. */
	id: string;
	title: LocalizedText;
	view: TrustedJsViewV0;
}

/** A named Ribbon Bar registration point owned by a host view. */
export interface TrustedJsRibbonBarRegistrationPointV0 {
	/** The target view id, without the `-ribbon` suffix. */
	readonly viewId: string;
	/** Registers one labeled section and removes it with the returned handle. */
	register(item: TrustedJsRibbonBarItemV0): DisposableV0;
}

export type TrustedJsRibbonBarKindV0 = `${string}-ribbon`;

export interface TrustedJsModeV0 {
	modeId: string;
	title: LocalizedText;
	order?: number;
	/** Enablement gating the switcher entry. */
	when?: EnablementExpr;
	mainView: TrustedJsViewV0;
	/** Modes sharing a key keep the main view mounted across switches. */
	mainViewKey?: string;
	ribbonView?: TrustedJsViewV0;
	titleBarActions?: TrustedJsViewV0;
	hideSidebar?: boolean;
}

/**
 * `settings-view` pages are listed in the plugin manager sidebar below a
 * divider, ordered by localized `title` ascending.
 * `<viewId>-ribbon` renders a labeled section in that view's Ribbon Bar.
 */
export type TrustedJsTrustedViewKindV0 =
	| "sidebar"
	| "settings-view"
	| "dialog-view"
	| "titlebar-group"
	| TrustedJsRibbonBarKindV0;

export interface TrustedJsPanelViewV0 {
	id: string;
	kind: TrustedJsTrustedViewKindV0;
	title: LocalizedText;
	view: TrustedJsViewV0;
	/** `dialog-view` width: the form sizes plus `full` (viewport width). Defaults to the host dialog width. */
	size?: "small" | "medium" | "large" | "full";
	/** settings-view only; defaults to the plugin manager. */
	settingsPlacement?: "root";
}

export interface TrustedJsWordEditorPropsV0 {
	word: PluginWordV0;
	layout: "simple" | "advanced";
}
export interface TrustedJsWordEditorV0 {
	id: string;
	kind: "word-editor";
	title: LocalizedText;
	view: ComponentType<TrustedJsWordEditorPropsV0>;
	/** Optional synchronous text-input shortcut. First matching contribution wins.
	 * Return undefined to pass through. Runs inside the host's insertion/edit transaction. */
	transformTextInput?(
		text: string,
		word: PluginWordV0,
		context: "insert" | "edit",
	): PluginWordPatchV0 | undefined;
}
/** Read-only adornments rendered at the right of a lyric word or line in the editor.
 * Read content through document.readSnapshot(); subscribe with document.onChanged.
 */
export interface TrustedJsLyricAdornmentPropsV0 {
	targetId: string;
}
export interface TrustedJsLyricAdornmentV0 {
	id: string;
	kind: "word-adornment" | "line-adornment";
	title: LocalizedText;
	view: ComponentType<TrustedJsLyricAdornmentPropsV0>;
}
export type TrustedJsTrustedViewV0 =
	| TrustedJsPanelViewV0
	| TrustedJsLyricAdornmentV0
	| TrustedJsWordEditorV0;

/** Shared segmentation consumer port. Uses the current host segmentation preferences; never edits the document. */
export interface TrustedJsSegmentationConfigV0 {
	splitCJK: boolean;
	splitEnglish: boolean;
	punctuationMode: "merge" | "standalone";
	punctuationWeight: number;
	removeEmptySegments: boolean;
	ignoreListText: string;
	customRules: Record<string, string[]>;
	lang: string;
}
export interface TrustedJsSegmentationV0 {
	isKanaOnly(text: string): boolean;
	getConfig?(): TrustedJsSegmentationConfigV0;
	setConfig?(config: TrustedJsSegmentationConfigV0): void;
	/** Omit segments for automatic segmentation; supply them to distribute time over explicit tokens. */
	segmentText(
		input: PluginRubySegmentV0,
		segments?: string[],
	): Promise<PluginRubySegmentV0[]>;
}

/** Per-word romanization suggestions for one line; index-aligned with `words`. */
export type TrustedJsRomanizationPredictorV0 = (
	words: PluginWordV0[],
	romanization: string,
) => string[];

/** Provider port for the host editor's inline per-word romanization suggestions. */
export interface TrustedJsRomanizationV0 {
	/** The latest active registration wins; disposed with the plugin. */
	registerPredictor(predict: TrustedJsRomanizationPredictorV0): DisposableV0;
}

/** Trusted-tier only: first-class pages and host view slots. */
export interface TrustedJsViewsV0 {
	/** Shared live lyrics preview. The host has priority, then plugins in mount order.
	 * Waiting instances render an empty slot. Provide a parent with a defined height. */
	readonly Preview: TrustedJsViewV0;
	registerMode(input: TrustedJsModeV0): DisposableV0;
	/**
	 * Gets the Ribbon Bar registration point belonging to a view. The built-in
	 * `edit`, `sync`, and `preview` mode ids are available, as are ids exposed
	 * by trusted-js modes and other host view containers.
	 */
	registerRibbonBar(viewId: string): TrustedJsRibbonBarRegistrationPointV0;
	registerView(input: TrustedJsTrustedViewV0): DisposableV0;
}

/** Host editing gestures and menus for plugin-owned lyric lists. */
export interface TrustedJsEditorV0 {
	/** Selects one existing line, clears word selection and scrolls it into view. Unknown ids throw. */
	revealLine(lineId: string): void;
	/** React hook. Rows need data-line-id and data-absolute-index; indicator CSS uses
	 * --drop-indicator-display and --drop-indicator-y. Unmount/unload cancels a drag.
	 * Selection remains available outside edit mode; reordering is edit-only. */
	useLineList(containerRef: RefObject<ComponentRef<"div"> | null>): {
		isDragging: boolean;
		isDraggingSource: boolean;
		onPointerDown(event: PointerEvent, lineId: string): void;
	};
	/** Wrap one row with the shared edit-only context menu, including contributed actions. */
	LineContextMenu: ComponentType<{ lineId: string; children: ReactElement }>;
}

/**
 * Everything a trusted-js plugin may reach. Implemented by the application
 * host and by `MockTrustedJsHost` (testing); both pass the same contract
 * suite, which is the freeze gate for this tier.
 */
export interface TrustedJsHostV0 {
	models: TrustedJsModelsV0;
	segmentation: TrustedJsSegmentationV0;
	romanization: TrustedJsRomanizationV0;
	editor: TrustedJsEditorV0;
	readonly sdkVersion: typeof TRUSTED_JS_SDK_VERSION;
	document: TrustedJsDocumentV0;
	selection: TrustedJsSelectionV0;
	project: TrustedJsProjectV0;
	audio: TrustedJsAudioV0;
	bpm: TrustedJsBpmV0;
	i18n: TrustedJsI18nV0;
	commands: TrustedJsCommandsV0;
	menus: TrustedJsMenusV0;
	titleBarActions: TrustedJsTitleBarActionsV0;
	notificationCenter: TrustedJsNotificationsV0;
	ui: TrustedJsUiV0;
	storage: TrustedJsStorageV0;
	files: TrustedJsFilesV0;
	network: TrustedJsNetworkV0;
	github: TrustedJsGithubV0;
	formats: TrustedJsFormatsV0;
	views: TrustedJsViewsV0;
}

export interface TrustedJsActivationContextV0 {
	pluginId: string;
	host: TrustedJsHostV0;
	/** Aborted when the plugin is unloaded, disabled or crash-disabled. */
	signal: AbortSignal;
}

export type TrustedJsCleanupV0 = () => void | Promise<void>;

/** What activate() may return: a cleanup, or nothing at all. */
// biome-ignore lint/suspicious/noConfusingVoidType: plain `activate(): void` plugins are valid
export type TrustedJsActivateResultV0 = TrustedJsCleanupV0 | undefined | void;

/**
 * Shape of a trusted-js plugin ES module (its default export or namespace).
 * Registrations made through `host` are disposed by the host after
 * `cleanup` runs; return a cleanup only for resources outside the host API.
 */
export interface TrustedJsPluginModuleV0 {
	activate(
		context: TrustedJsActivationContextV0,
	): TrustedJsActivateResultV0 | Promise<TrustedJsActivateResultV0>;
}

/** Single-file authoring shape. Toolkit reads the literal metadata at build time. */
export interface TrustedJsPluginDefinitionV0 extends TrustedJsPluginModuleV0 {
	id: string;
	name: string;
	version: string;
	apiVersion?: number;
	description?: string;
	author?: string;
	homepage?: string;
	capabilities?: readonly string[];
	fileExtensions?: readonly string[];
	contributes?: Record<string, unknown>;
	/** Optional output entry name; defaults to index.js. */
	entry?: string;
}

/** Identity helper giving plugin authors type checking on their module shape. */
export function definePlugin(
	module: TrustedJsPluginDefinitionV0,
): TrustedJsPluginDefinitionV0;
export function definePlugin(
	module: TrustedJsPluginModuleV0,
): TrustedJsPluginModuleV0;
export function definePlugin(
	module: TrustedJsPluginModuleV0,
): TrustedJsPluginModuleV0 {
	return module;
}
