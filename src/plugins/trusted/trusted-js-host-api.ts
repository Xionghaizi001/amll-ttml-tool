import { cancelledAudioFetch, emitPluginDownloadProgress, fetchAudio, finishAudioAcquisition, toAudioFile } from "./audio-acquisition";
import { globalStore } from "$/states/store";
import { planAudioRoute, processAudioFile, processProviderAudioAtom, defaultAudioRouteAtom, registerAudioProcessor } from "./audio-processors";
import { registerAudioProvider } from "./audio-providers";
import type { ModelRuntimePort } from "$/kernel/platform/models";
import { createTrustedJsModels } from "./trusted-js-models";
import type {
	Capability,
	EnablementContext,
	FormResultV0,
	FormSchemaV0,
	JsonValue,
	LocalizedText,
	NotifyParams,
	PluginSelectionV0,
} from "@amll-ttml-tool/plugin-api";
import {
	evaluateEnablement,
	formatPluginString,
	localizeText,
	parseEnablement,
} from "@amll-ttml-tool/plugin-api";
import type {
	DocumentChangedEventV0,
	TrustedJsHostV0,
	TrustedJsRomanizationPredictorV0,
	TrustedJsAudioStateV0,
	TrustedJsAudioFileV0,
	TrustedJsBpmStateV0,
	TrustedJsModeV0,
	TrustedJsProjectInfoV0,
} from "@amll-ttml-tool/plugin-sdk-js";
import { TRUSTED_JS_SDK_VERSION } from "@amll-ttml-tool/plugin-sdk-js";
import type { Disposable } from "$/kernel/commands";
import type { TTMLLyric } from "$/types/ttml";
import type { ExtensionScope } from "$/kernel/extensions";
import {
	createDocumentFromPluginLines,
	createSeededIdAllocator,
	type PluginDocumentGateway,
	toPluginDocument,
} from "$/plugins/adapters/plugin-document";

import { isValidAudioFile } from "$/plugins/adapters/audio-file";
import type { PluginNetworkPort } from "$/plugins/adapters/plugin-network";
import {
	createTrustedJsFiles,
	type TrustedJsFilePort,
} from "./trusted-js-files";

export interface TrustedJsKvPort {
	read(pluginId: string): Promise<Record<string, JsonValue>>;
	apply(
		pluginId: string,
		changes: { set: Record<string, JsonValue>; deleted: string[] },
	): Promise<void>;
}

/** Outbound HTTP port (`network.http`); see `createPluginNetworkPort`. */
export type TrustedJsNetworkPort = PluginNetworkPort;

/** Open-state of plugin dialog views; see `PluginViewService`. */
export interface TrustedJsViewPort {
	open(pluginId: string, viewId: string): void;
	close(viewId: string, pluginId?: string): void;
	closeAllOf(pluginId: string): void;
}

/**
 * Host services the trusted-js host is assembled from. Pure ports, so the
 * real host (EditorDocumentService + PluginDocumentGateway + ExtensionRegistry)
 * runs under the protocol contract suite in Node exactly like the mock.
 */
export interface TrustedJsHostPorts {
	segmentation: TrustedJsHostV0["segmentation"];
	/** Installs the editor's romanization predictor; returns its removal. */
	registerRomanizationPredictor(
		predict: TrustedJsRomanizationPredictorV0,
	): () => void;
	/** One transaction path and revision conflict rule for plugin edits. */
	documents: PluginDocumentGateway;
	createEditor(
		pluginId: string,
		signal: AbortSignal,
	): TrustedJsHostV0["editor"];
	subscribeDocumentChanges(
		listener: (event: DocumentChangedEventV0) => void,
	): () => void;
	getSelection(): PluginSelectionV0;
	subscribeSelectionChanges(
		listener: (selection: PluginSelectionV0) => void,
	): () => void;
	/** Read-only project identity (id + current save file name). */
	getProjectInfo(): TrustedJsProjectInfoV0;
	connectBpm(
		sidebarViewId: string,
		onTap: (timeSeconds: number) => void,
	): () => void;
	setBpmTapMode(
		mode: import("@amll-ttml-tool/plugin-sdk-js").TrustedJsTapModeV0,
	): void;
	getBpmTapKeyLabel(): string;
	applyBpmCalibration(
		result: import("@amll-ttml-tool/plugin-sdk-js").TrustedJsBeatResultV0,
	): void;
	getAudioState(): TrustedJsAudioStateV0;
	/** Open-audio path (decode + tag metadata merge); rejects when decoding fails. */
	loadAudio(file: File): Promise<void>;
	registerAudioTrack?(
		owner: string,
		options: import("@amll-ttml-tool/plugin-sdk-js").TrustedJsAudioTrackOptionsV0,
	): {
		id: string;
		getState(): import("@amll-ttml-tool/plugin-sdk-js").TrustedJsAudioTrackStateV0;
		setName(name: string): void;
		setVolume(volume: number): void;
		load(file: File): Promise<void>;
		generateSpectrogram?(options?: {
			name?: string;
			file?: File;
		}): Promise<void>;
		dispose(): void;
	};
	getAudioTracks?(): import("@amll-ttml-tool/plugin-sdk-js").TrustedJsAudioTrackStateV0[];
	subscribeAudioChanges(
		listener: (state: TrustedJsAudioStateV0) => void,
	): () => void;
	getBpmState(): TrustedJsBpmStateV0;
	subscribeBpmChanges(
		listener: (state: TrustedJsBpmStateV0) => void,
	): () => void;
	setBpmScale(scale: number): void;
	setBpmFollowPlaybackRate(value: boolean): void;
	setShowBeatLines(value: boolean): void;
	tapBpm(timeSeconds?: number): void;
	resetBpm(): void;
	/** File → Open commit path; resolves false when the user keeps the current document. */
	importDocument(
		lyric: TTMLLyric,
		options: { label: string; signal: AbortSignal },
	): Promise<boolean>;
	/** Host UI locale for `i18n`; the application passes i18next's language. */
	getLocale(): string;
	subscribeLocaleChanges(listener: (locale: string) => void): () => void;
	showForm(schema: FormSchemaV0, signal: AbortSignal): Promise<FormResultV0>;
	notify(
		params: NotifyParams,
		meta: {
			pluginId: string;
			capabilities: readonly Capability[];
			development?: boolean;
			executeCommand: TrustedJsHostV0["commands"]["execute"];
		},
	): void;
	registerNotificationHandler: (
		handler: Parameters<
			TrustedJsHostV0["notificationCenter"]["registerHandler"]
		>[0],
	) => () => void;
	openSettings(pluginId: string, viewId: string): void;
	getNotificationSources: TrustedJsHostV0["notificationCenter"]["getSources"];
	subscribeNotificationSources(listener: () => void): () => void;
	/** The `amll-extensions/plugin-kv` namespace store, keyed by plugin id. */
	kv: TrustedJsKvPort;
	models: ModelRuntimePort;
	files: TrustedJsFilePort;
	network: TrustedJsNetworkPort;
	createGithub(signal: AbortSignal): TrustedJsHostV0["github"];
	executeCommand(id: string, args?: JsonValue): Promise<unknown>;
	views: TrustedJsViewPort;
	Preview: TrustedJsHostV0["views"]["Preview"];
	getEnablementContext(): EnablementContext;
	/**
	 * Mode registration entry. The application host passes the same
	 * `registerHostMode` core.modes uses, so builtin and SDK modes share one
	 * path (switch shortcut included); tests pass `scope.registerMode`.
	 */
	registerMode(scope: ExtensionScope, input: TrustedJsModeV0): Disposable;
	/** Unique seed for ids of inserted lines/words; injectable for tests. */
	createEditSeed?(pluginId: string): string;
}

export interface TrustedJsHostHandle {
	host: TrustedJsHostV0;
	/** Drops host-owned subscriptions (document/selection listeners) and closes the plugin's open dialogs; scope disposal is separate. */
	dispose(): void;
}

let seedSequence = 0;
const defaultEditSeed = (pluginId: string): string => {
	seedSequence += 1;
	const compact = pluginId.replace(/[^a-zA-Z0-9]+/g, "").slice(0, 12);
	return `tj-${compact}-${Date.now().toString(36)}-${seedSequence}`;
};

/**
 * Builds the `TrustedJsHostV0` surface for one plugin. Every registration is
 * a thin wrapper over the plugin's ExtensionScope (own-namespace enforcement
 * and disposal come from the registry), document access is projected and
 * merged by the shared PluginDocumentGateway, and the kv store is the
 * per-plugin namespace.
 */
export const createTrustedJsHost = (
	ports: TrustedJsHostPorts,
	{
		pluginId,
		scope,
		signal,
		strings = {},
		capabilities = [],
		development = false,
		fileExtensions,
		networkDomains = [],
		pluginIcon,
	}: {
		pluginId: string;
		scope: ExtensionScope;
		capabilities?: readonly Capability[];
		development?: boolean;
		fileExtensions?: readonly string[];
		networkDomains?: readonly string[];
		pluginIcon?: string;
		signal?: AbortSignal;
		/** Validated `contributes.strings` table of the loaded package. */
		strings?: Readonly<Record<string, LocalizedText>>;
	},
): TrustedJsHostHandle => {
	const nextSeed = ports.createEditSeed ?? defaultEditSeed;
	const notificationSource = {
		pluginId,
		capabilities: [...capabilities],
		development,
		executeCommand: async (id: string, args?: JsonValue) => {
			assertActive();
			const result = await ports.executeCommand(id, args);
			assertActive();
			return result;
		},
	};
	const unsubscribers = new Set<() => void>();
	const lifecycle = new AbortController();
	const assertActive = () => {
		if (lifecycle.signal.aborted)
			throw new Error(`Plugin ${pluginId} host is disposed`);
	};
	const track = (unsubscribe: () => void) => {
		unsubscribers.add(unsubscribe);
		return {
			dispose: () => {
				if (unsubscribers.delete(unsubscribe)) unsubscribe();
			},
		};
	};

	const github = ports.createGithub(lifecycle.signal);
	const assertGithub = () => {
		assertActive();
		if (pluginId !== "github.auth") throw new Error("Use the github.auth provider commands");
	};
	const assertNotificationProvider = () => {
		assertActive();
		if (pluginId !== "builtin.notification-center") throw new Error("Notification delivery is reserved for builtin.notification-center");
	};
	const editor = ports.createEditor(pluginId, lifecycle.signal);
	// A caller may load the result of an explicit route in a separate call.
	const routedFiles = new WeakSet<TrustedJsAudioFileV0>();
	const host: TrustedJsHostV0 = {
		sdkVersion: TRUSTED_JS_SDK_VERSION,
		segmentation: {
			isKanaOnly: (text) => {
				assertActive();
				return ports.segmentation.isKanaOnly(text);
			},
			getConfig: () => ports.segmentation.getConfig?.() ?? {
				splitCJK: true, splitEnglish: false, punctuationMode: "merge", punctuationWeight: 0.2,
				removeEmptySegments: true, ignoreListText: "", customRules: {}, lang: "en-us",
			},
			setConfig: (config) => {
				assertActive();
				ports.segmentation.setConfig?.(config);
			},
			segmentText: async (input, segments) => {
				assertActive();
				const result = await ports.segmentation.segmentText(input, segments);
				assertActive();
				return result;
			},
		},
		romanization: {
			registerPredictor: (predict) => {
				assertActive();
				return track(ports.registerRomanizationPredictor(predict));
			},
		},
		editor: {
			...editor,
			revealLine: (id) => {
				assertActive();
				editor.revealLine(id);
			},
		},
		document: {
			readSnapshot: () => ports.documents.getDocument({ includeRuby: true }),
			get revision() {
				return ports.documents.getRevision();
			},
			applyEdit: (ops, label, options) => {
				if (lifecycle.signal.aborted)
					return {
						ok: false,
						error: {
							code: "cancelled",
							message: `Plugin ${pluginId} host is disposed`,
						},
					};
				return ports.documents.applyEdit({
					pluginId,
					label,
					expectedRevision: options?.expectedRevision ?? -1,
					ops: [...ops],
					idSeed: nextSeed(pluginId),
				});
			},
			onChanged: (listener) => {
				assertActive();
				const reportError = (error: unknown) =>
					console.warn(`Plugin ${pluginId} document.onChanged failed`, error);
				return track(
					ports.subscribeDocumentChanges((event) => {
						try {
							Promise.resolve(listener(event)).catch(reportError);
						} catch (error) {
							reportError(error);
						}
					}),
				);
			},
		},
		selection: {
			get: () => ports.getSelection(),
			onChanged: (listener) => {
				assertActive();
				return track(ports.subscribeSelectionChanges(listener));
			},
		},
		project: {
			getInfo: () => ports.getProjectInfo(),
			importDocument: async ({ lines, metadata }, label) => {
				const cancelled = {
					ok: false as const,
					error: {
						code: "cancelled" as const,
						message: "The current document was kept",
					},
				};
				if (lifecycle.signal.aborted) return cancelled;
				const lyric = createDocumentFromPluginLines(
					lines,
					metadata,
					createSeededIdAllocator(nextSeed(pluginId)),
				);
				if (
					!(await ports.importDocument(lyric, {
						label,
						signal: lifecycle.signal,
					}))
				)
					return cancelled;
				return { ok: true, value: { revision: ports.documents.getRevision() } };
			},
		},
		audio: {
			getState: () => ports.getAudioState(),
			registerProvider: (provider) => {
				assertActive();
				return track(registerAudioProvider(pluginId, provider, pluginIcon));
			},
			registerProcessor: (processor) => {
				assertActive();
				return track(registerAudioProcessor(pluginId, processor));
			},
			registerTrack: (options) => {
				assertActive();
				if (!ports.registerAudioTrack) {
					throw new Error("Audio tracks are not supported by this host");
				}
				const handle = ports.registerAudioTrack(pluginId, options);
				let disposed = false;
				const dispose = () => {
					if (disposed) return;
					disposed = true;
					handle.dispose();
				};
				const tracked = track(dispose);
				return {
					id: handle.id,
					getState: () => {
						assertActive();
						return handle.getState();
					},
					setName: (name) => {
						assertActive();
						handle.setName(name);
					},
					setVolume: (volume) => {
						assertActive();
						handle.setVolume(volume);
					},
					load: async (file) => {
						const cancelled = {
							ok: false as const,
							error: {
								code: "cancelled" as const,
								message: `Plugin ${pluginId} host is disposed`,
							},
						};
						if (lifecycle.signal.aborted || disposed) return cancelled;
						if (!isValidAudioFile(file)) {
							return {
								ok: false,
								error: {
									code: "invalid-params",
									message:
										"Expected a non-empty ArrayBuffer and an audio file name",
								},
							};
						}
						try {
							await handle.load(toAudioFile(file));
						} catch (error) {
							if (lifecycle.signal.aborted || disposed) return cancelled;
							return {
								ok: false,
								error: {
									code: "internal",
									message:
										error instanceof Error ? error.message : String(error),
								},
							};
						}
						return lifecycle.signal.aborted || disposed
							? cancelled
							: { ok: true, value: null };
					},
					generateSpectrogram: async (specOptions) => {
						const cancelled = {
							ok: false as const,
							error: {
								code: "cancelled" as const,
								message: `Plugin ${pluginId} host is disposed`,
							},
						};
						if (lifecycle.signal.aborted || disposed) return cancelled;
						if (!handle.generateSpectrogram) {
							return {
								ok: false,
								error: {
									code: "internal",
									message: "Track spectrogram generation is not supported",
								},
							};
						}
						if (
							specOptions?.file !== undefined &&
							!isValidAudioFile(specOptions.file)
						) {
							return {
								ok: false,
								error: {
									code: "invalid-params",
									message:
										"Expected a non-empty ArrayBuffer and an audio file name",
								},
							};
						}
						if (
							specOptions?.name !== undefined &&
							(typeof specOptions.name !== "string" ||
								!specOptions.name.trim())
						) {
							return {
								ok: false,
								error: {
									code: "invalid-params",
									message: "Spectrogram name must be a non-empty string",
								},
							};
						}
						try {
							await handle.generateSpectrogram({
								name: specOptions?.name,
								file: specOptions?.file
									? toAudioFile(specOptions.file)
									: undefined,
							});
						} catch (error) {
							if (lifecycle.signal.aborted || disposed) return cancelled;
							return {
								ok: false,
								error: {
									code: "internal",
									message:
										error instanceof Error ? error.message : String(error),
								},
							};
						}
						return lifecycle.signal.aborted || disposed
							? cancelled
							: { ok: true, value: null };
					},
					dispose: () => tracked.dispose(),
				};
			},
			getTracks: () => ports.getAudioTracks?.() ?? [],
			fetch: async (request) => {
				assertActive();
				if (!request?.source) return { ok: false, error: { category: "unsupported-source", message: "audio source is required", retryable: false } };
				const signal = request.signal
					? AbortSignal.any([lifecycle.signal, request.signal])
					: lifecycle.signal;
				const result = await fetchAudio({ ...request, signal });
				return signal.aborted ? cancelledAudioFetch() : result;
			},
			acquire: async (request) => {
				const steps = request?.steps === undefined ? ["fetch"] : request.steps;
				const process = steps?.[1] === "process";
				const shouldLoad = Array.isArray(steps) && steps.at(-1) === "load";
				const route = request?.route === undefined && (process || shouldLoad)
					? globalStore.get(processProviderAudioAtom) ? globalStore.get(defaultAudioRouteAtom) : []
					: request?.route;
				if (!Array.isArray(steps) || steps[0] !== "fetch" ||
					steps.length !== 1 + Number(process) + Number(shouldLoad) ||
					(!process && request?.route !== undefined) ||
					((process || shouldLoad) && (!Array.isArray(route) || [...route].some(id => typeof id !== "string" || !id.trim()))))
					return {
						ok: false, failedStep: "steps", completedSteps: [],
						error: { code: "invalid-params", message: "Expected fetch, optional process with route, and optional load" },
					};
				const plan = planAudioRoute(route ?? []);
				const signal = request?.signal ? AbortSignal.any([request.signal, lifecycle.signal]) : lifecycle.signal;
				const fetched = await host.audio.fetch(request);
				if (!fetched.ok)
					return { ...fetched, failedStep: "fetch", completedSteps: [] };
				return finishAudioAcquisition(
					fetched, plan, signal,
					shouldLoad ? (file) => host.audio.load(file) : undefined,
					process || shouldLoad ? routedFiles : undefined,
				);
			},
			load: async (file) => {
				const cancelled = {
					ok: false as const,
					error: {
						code: "cancelled" as const,
						message: `Plugin ${pluginId} host is disposed`,
					},
				};
				if (lifecycle.signal.aborted) return cancelled;
				if (!isValidAudioFile(file))
					return {
						ok: false,
						error: {
							code: "invalid-params",
							message:
								"Expected a non-empty ArrayBuffer and an audio file name",
						},
					};
				try {
					if (!routedFiles.has(file) && globalStore.get(processProviderAudioAtom)) {
						const route = globalStore.get(defaultAudioRouteAtom);
						if (route.length) file = await processAudioFile(file, route, lifecycle.signal);
					}
					if (lifecycle.signal.aborted) return cancelled;
					await ports.loadAudio(toAudioFile(file));
				} catch (error) {
					if (lifecycle.signal.aborted) return cancelled;
					return {
						ok: false,
						error: {
							code: "internal",
							message: error instanceof Error ? error.message : String(error),
						},
					};
				}
				return lifecycle.signal.aborted ? cancelled : { ok: true, value: null };
			},
			onChanged: (listener) => {
				assertActive();
				return track(ports.subscribeAudioChanges(listener));
			},
		},
		bpm: {
			connect: (viewId, onTap) => {
				assertActive();
				if (!viewId.startsWith(pluginId + "."))
					throw new Error("BPM view must belong to the plugin");
				return track(ports.connectBpm(viewId, onTap));
			},
			setTapMode: (mode) => {
				assertActive();
				ports.setBpmTapMode(mode);
			},
			getTapKeyLabel: () => ports.getBpmTapKeyLabel(),
			applyCalibration: (result) => {
				assertActive();
				ports.applyBpmCalibration(result);
			},
			getState: () => ports.getBpmState(),
			onChanged: (listener) => {
				assertActive();
				return track(ports.subscribeBpmChanges(listener));
			},
			setScale: (scale) => {
				assertActive();
				ports.setBpmScale(scale);
			},
			setFollowPlaybackRate: (value) => {
				assertActive();
				ports.setBpmFollowPlaybackRate(value);
			},
			setShowBeatLines: (value) => {
				assertActive();
				ports.setShowBeatLines(value);
			},
			tap: (timeSeconds) => {
				assertActive();
				ports.tapBpm(timeSeconds);
			},
			reset: () => {
				assertActive();
				ports.resetBpm();
			},
		},
		i18n: {
			get locale() {
				return ports.getLocale();
			},
			t: (key, params) =>
				Object.hasOwn(strings, key)
					? formatPluginString(
						localizeText(
							scope.resolveOwnText(`/strings/${key}`, strings[key]),
							ports.getLocale(),
						),
						params,
					)
					: key,
			// Also fires when a language pack overriding this table is enabled
			// or disabled: either way the plugin must re-read its texts.
			onLocaleChanged: (listener) => {
				assertActive();
				const notify = (locale: string) => {
					try {
						listener(locale);
					} catch (error) {
						console.warn(
							`Plugin ${pluginId} i18n.onLocaleChanged failed`,
							error,
						);
					}
				};
				const overrides = scope.onOwnOverridesChanged(() =>
					notify(ports.getLocale()),
				);
				const unsubscribe = ports.subscribeLocaleChanges(notify);
				return track(() => {
					unsubscribe();
					overrides.dispose();
				});
			},
		},
		commands: {
			execute: notificationSource.executeCommand,
			register: (input) => {
				assertActive();
				const enablement =
					input.enablement === undefined
						? undefined
						: parseEnablement(input.enablement);
				return scope.registerCommand({
					id: input.id,
					title: input.title,
					category: input.category,
					handler: (args) => input.handler(args as JsonValue | undefined),
					enablement:
						enablement === undefined
							? undefined
							: () =>
								evaluateEnablement(
									enablement.ast,
									ports.getEnablementContext(),
									enablement.unknownIdents,
								),
				});
			},
		},
		menus: {
			register: (input) => {
				assertActive();
				return scope.registerMenu(input);
			},
		},
		titleBarActions: {
			registerView: ({ slot, ...input }) => {
				assertActive();
				return scope.registerTrustedView({
					...input,
					titleBarSlot: slot,
					kind: "titlebar-group",
				});
			},
			register: (input) => {
				assertActive();
				return scope.registerTitleBarAction(input);
			},
		},
		ui: {
			openSettings: (viewId) => {
				assertActive();
				if (!viewId.startsWith(`${pluginId}.`))
					throw new Error("Settings view must belong to the plugin");
				ports.openSettings(pluginId, viewId);
			},
			showForm: (schema) =>
				lifecycle.signal.aborted
					? Promise.resolve({ submitted: false })
					: ports.showForm(schema, lifecycle.signal),
			notify: (params) => {
				assertActive();
				ports.notify(params, notificationSource);
			},
			openView: (viewId) => {
				assertActive();
				ports.views.open(pluginId, viewId);
			},
			closeView: (viewId) => {
				if (lifecycle.signal.aborted) return;
				// A plugin may only close its own dialogs; foreign ids are ignored.
				if (viewId.startsWith(`${pluginId}.`))
					ports.views.close(viewId, pluginId);
			},
		},
		github: {
			authenticate: (token) => {
				assertGithub();
				return github.authenticate(token);
			},
			getIdentity: () => {
				assertGithub();
				return github.getIdentity();
			},
			logout: () => {
				assertGithub();
				github.logout();
			},
			post: (path, body) => {
				assertGithub();
				return github.post(path, body);
			},
		},
		notificationCenter: {
			getSources: () => { assertNotificationProvider(); return ports.getNotificationSources(); },
			onSourcesChanged: (listener) => { assertNotificationProvider(); return track(ports.subscribeNotificationSources(listener)); },
			registerHandler: (handler) => {
				assertNotificationProvider();
				return track(ports.registerNotificationHandler(handler));
			},
		},
		network: {
			request: (request) =>
				ports.network.request(request, {
					pluginId,
					signal: lifecycle.signal,
				}),
			requestWithAuthorization: async (request, value) => {
				if (!capabilities.includes("network.http")) {
					return {
						ok: false,
						error: { code: "permission-denied", message: "network.http required" },
					};
				}
				return ports.network.request(request, {
					pluginId,
					signal: lifecycle.signal,
					authorization: { value, domains: networkDomains },
				});
			},
			download: (request, options) =>
				ports.network.download(request, {
					pluginId,
					signal: lifecycle.signal,
					onProgress: (receivedBytes, totalBytes) => {
						emitPluginDownloadProgress(pluginId, receivedBytes, totalBytes);
						options?.onProgress?.(receivedBytes, totalBytes);
					},
				}),
			isOffline: () => ports.network.isOffline(),
		},
		storage: {
			kv: {
				get: async (key) => (await ports.kv.read(pluginId))[key] ?? null,
				set: async (key, value) => {
					assertActive();
					await ports.kv.apply(pluginId, {
						set: { [key]: value },
						deleted: [],
					});
				},
				delete: async (key) => {
					assertActive();
					await ports.kv.apply(pluginId, { set: {}, deleted: [key] });
				},
				keys: async () => Object.keys(await ports.kv.read(pluginId)).sort(),
			},
		},
		models: createTrustedJsModels(ports.models, capabilities.includes("models.inference"), lifecycle.signal),
		files: createTrustedJsFiles(ports.files, {
			pluginId,
			allowed: capabilities.includes("files.local"),
			lifecycle: lifecycle.signal,
			fileExtensions,
			development,
		}),
		formats: {
			enableLocalizedTtml: () => {
				assertActive();
				return scope.enableLocalizedTtml();
			},
			register: (provider) => {
				assertActive();
				const { importer, exporter } = provider;
				return scope.registerFormatProvider({
					formatId: provider.formatId,
					title: provider.title,
					extensions: provider.extensions,
					mimeType: provider.mimeType,
					order: provider.order,
					importer:
						importer === undefined
							? undefined
							: async ({ text, fileName }) => {
								const result = await importer({ text, fileName });
								return createDocumentFromPluginLines(
									result.lines,
									result.metadata,
									createSeededIdAllocator(nextSeed(pluginId)),
								);
							},
					exporter:
						exporter === undefined
							? undefined
							: async ({ lyric, fileName }) => {
								const { lines, metadata } = toPluginDocument(lyric, 0, {
									includeRuby: true,
								});
								return exporter({ document: { lines, metadata }, fileName });
							},
				});
			},
		},
		views: {
			Preview: ports.Preview,
			registerMode: (input) => {
				assertActive();
				return ports.registerMode(scope, input);
			},
			registerRibbonBar: (viewId) => {
				assertActive();
				const point = scope.registerRibbonBar(viewId);
				return {
					viewId,
					register: (input) => {
						assertActive();
						return point.register(input);
					},
				};
			},
			registerView: (input) => {
				assertActive();
				return scope.registerTrustedView(input);
			},
		},
	};

	const dispose = () => {
		if (lifecycle.signal.aborted) return;
		signal?.removeEventListener("abort", dispose);
		lifecycle.abort();
		for (const unsubscribe of [...unsubscribers]) unsubscribe();
		unsubscribers.clear();
		ports.views.closeAllOf(pluginId);
	};
	if (signal?.aborted) dispose();
	else signal?.addEventListener("abort", dispose, { once: true });
	return { host, dispose };
};
