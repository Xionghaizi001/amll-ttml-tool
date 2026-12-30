import { modelRuntime } from "$/platform/models";
import { commandRegistry } from "$/modules/keyboard/registry";
import { createGithubAuth } from "$/plugins/adapters/github-auth";
import { registerRomanizationPredictor } from "$/plugins/adapters/romanization";
import { pluginSegmentation } from "$/plugins/adapters/segmentation";
import { createPluginEditor } from "$/plugins/ui/plugin-editor";
import { PluginPreview } from "$/plugins/ui/PreviewSession";
import { TrustedJsStateStorage } from "./trusted-js-state-storage";
import type { TrustedJsHostV0 } from "@amll-ttml-tool/plugin-sdk-js";
import { notifyPlugin, registerNotificationHandler, toast } from "$/plugins/adapters/notifications";
import { globalStore } from "$/states/store";
import { settingsDialogAtom, settingsTabAtom, pluginStoreDependencyAtom, pluginStoreDialogAtom, pluginStoreSectionAtom } from "$/states/dialogs";
import i18n from "i18next";
import { createElement } from "react";
import semverGt from "semver/functions/gt";
import { FILE_EXTENSION_WILDCARD_WARNING, findAudioMenuCommands, parseTrustedJsPackage } from "@amll-ttml-tool/plugin-api";
import { IndexedDbTrustedJsStorage } from "$/platform/storage/IndexedDbTrustedJsStorage";
import { InstalledTrustedJsService } from "./installed-trusted-js";
import { getHostEnablementContext } from "$/plugins/adapters/enablement-context";
import { localizeText } from "$/plugins/ui/localize";
import { extensionRegistry } from "$/plugins/adapters/extension-host";
import {
	getHostProjectInfo,
	getHostAudioState,
	getHostAudioTracks,
	registerHostAudioTrack,
 connectHostBpm, setHostBpmTapMode, getHostBpmTapKeyLabel, applyHostBpmCalibration,
	subscribeHostAudioChanges,
	getHostBpmState,
	subscribeHostBpmChanges,
	setHostBpmScale,
	setHostBpmFollowPlaybackRate,
	setHostShowBeatLines,
	tapHostBpm,
	resetHostBpm,
	getHostSelection,
	pluginDocumentGateway,
	pluginKvStorage,
	pluginNetworkPort,
	subscribeHostDocumentChanges,
	subscribeHostSelectionChanges,
} from "$/plugins/adapters/host-services";
import { lyricFileFlow, platformFilePicker } from "$/plugins/adapters/lyric-file-flow-host";
import { registerHostMode } from "$/plugins/adapters/mode-contributions";
import { loadRemotePluginCatalog } from "$/plugins/store/catalog-client";
import { declarativeFormService } from "$/plugins/ui/declarative-form-service";
import { pluginViewService } from "$/plugins/ui/plugin-view-host";
import { FACTORY_TRUSTED_JS_PLUGINS } from "./factory-plugins";
import { trustedJsConsentService } from "./trusted-consent-service";
import {
	createTrustedJsHost,
	type TrustedJsHostPorts,
} from "./trusted-js-host-api";
import {
	resolveTrustedJsLoadPlan,
	type TrustedJsFactoryUpdateState,
	type TrustedJsLoadPlanItem,
	type TrustedJsLoadResolution,
} from "./trusted-js-load-plan";
import {
	TrustedJsPluginService,
	type TrustedJsPluginEntry,
	type TrustedJsPluginStateRecord,
	type TrustedJsStatePort,
} from "./trusted-js-service";
import { dependencyOrder } from "./dependencies";
import { createOverrideConflictNotices, resolveEntryOverrides } from "./plugin-overrides";
import { checkDependencyActivation, checkDependencyGraph, getCommandDependency, registerDependencySource } from "./dependency-context";

/**
 * Application ports behind the public `TrustedJsHostV0`. Document access and
 * kv storage share the host transaction and namespace rules.
 * Modes go through the same entry as core.modes.
 */
const trustedJsHostPorts: TrustedJsHostPorts = {
	models: modelRuntime,
	documents: pluginDocumentGateway,
 segmentation: pluginSegmentation,
	registerRomanizationPredictor,
 createEditor: createPluginEditor,
	subscribeDocumentChanges: subscribeHostDocumentChanges,
	getSelection: getHostSelection,
	subscribeSelectionChanges: subscribeHostSelectionChanges,
	getProjectInfo: getHostProjectInfo,
	getAudioState: getHostAudioState,
	loadAudio: (file) => lyricFileFlow.loadAudio(file),
	registerAudioTrack: registerHostAudioTrack,
	getAudioTracks: getHostAudioTracks,
 connectBpm: connectHostBpm, setBpmTapMode: setHostBpmTapMode, getBpmTapKeyLabel: getHostBpmTapKeyLabel, applyBpmCalibration: applyHostBpmCalibration,
	subscribeAudioChanges: subscribeHostAudioChanges,
	getBpmState: getHostBpmState,
	subscribeBpmChanges: subscribeHostBpmChanges,
	setBpmScale: setHostBpmScale,
	setBpmFollowPlaybackRate: setHostBpmFollowPlaybackRate,
	setShowBeatLines: setHostShowBeatLines,
	tapBpm: tapHostBpm,
	resetBpm: resetHostBpm,
	importDocument: async (lyric, { label, signal }) => {
		const expectedRevision = pluginDocumentGateway.getRevision();
		const projectId = getHostProjectInfo().projectId;
		const confirmed = await lyricFileFlow.confirmDiscard({
			title: i18n.t("confirmDialog.importFile.title", "确认导入歌词"),
			description: i18n.t(
				"confirmDialog.importFile.description",
				"当前文件有未保存的更改。如果继续，这些更改将会丢失。确定要导入歌词吗？",
			),
		});
		if (!confirmed || signal.aborted || getHostProjectInfo().projectId !== projectId)
			return false;
		try {
			await lyricFileFlow.commitImportedLyric(lyric, { label, expectedRevision, signal });
		} catch (error) {
			if (signal.aborted) return false;
			throw error;
		}
		return true;
	},
	getLocale: () => i18n.language,
	subscribeLocaleChanges: (listener) => {
		i18n.on("languageChanged", listener);
		return () => i18n.off("languageChanged", listener);
	},
	showForm: (schema, signal) => declarativeFormService.showForm(schema, signal),
	notify: notifyPlugin,
	registerNotificationHandler,
	getNotificationSources: () => {
		const entries = new Map(FACTORY_TRUSTED_JS_PLUGINS.map((entry) => [entry.id, entry]));
		for (const record of installedTrustedJsService.list()) entries.set(record.id, installedTrustedJsService.entry(record.id)!);
		for (const live of trustedJsPluginService.getLoaded()) entries.set(live.id, trustedJsPluginService.getEntry(live.id)!);
		return [
			{ id: "$app", name: i18n.t("notifications.application", "应用") },
			...[...entries.values()]
				.filter((entry) => entry.capabilities?.includes("ui.notify"))
				.map((entry) => {
					const title = entry.strings?.["source.title"] ?? entry.strings?.title;
					return {
						id: entry.id,
						name: title ? localizeText(title, i18n.language) : entry.name,
					};
				}),
		];
	},
	subscribeNotificationSources: (listener) => {
		const unsubscribers = [installedTrustedJsService.subscribe(listener), trustedJsPluginService.subscribe(listener)];
		return () => { for (const unsubscribe of unsubscribers) unsubscribe(); };
	},
	openSettings: (pluginId, viewId) => {
		const view = extensionRegistry.contributions
			.getTrustedViews("settings-view")
			.find(
				(item) =>
					item.id === viewId &&
					item.owner.kind === "plugin" &&
					item.owner.pluginId === pluginId,
			);
		if (!view) throw new Error("Unknown settings view");
		const root = view.settingsPlacement === "root";
		globalStore.set(root ? settingsTabAtom : pluginStoreSectionAtom, viewId);
		globalStore.set(pluginStoreDialogAtom, !root);
		globalStore.set(settingsDialogAtom, true);
	},
	kv: pluginKvStorage,
	files: {
		getDocumentSessionSignal: () => lyricFileFlow.getDocumentSessionSignal(),
		pickFile: async (options, pluginId, signal, warnOnWildcard) => {
			if (warnOnWildcard || options.writable) {
				const writeDescription = options.writable
					? i18n.t("pluginFiles.writeDescription", "插件 {pluginId} 可读取并覆盖你接下来选择的文件。", { pluginId })
					: undefined;
				const result = await declarativeFormService.showForm({
					title: warnOnWildcard
						? i18n.t("pluginFiles.wildcardTitle", "文件访问警告")
						: i18n.t("pluginFiles.writeTitle", "允许插件修改本地文件？"),
					description: warnOnWildcard
						? [FILE_EXTENSION_WILDCARD_WARNING, writeDescription].filter(Boolean).join("\n\n")
						: writeDescription,
					submitLabel: i18n.t("pluginFiles.selectFile", "选择文件"),
					fields: [],
				}, signal, { fullScreen: warnOnWildcard });
				if (!result.submitted) return null;
			}
			if (signal.aborted) return null;
			return platformFilePicker.pickFile(options);
		},
	},
	network: pluginNetworkPort,
	executeCommand: (id, args) => commandRegistry.execute(id, args),
	createGithub: (signal) => createGithubAuth({
		isOffline: () => pluginNetworkPort.isOffline(),
		storage: {
			getItem: (key) => localStorage.getItem(key),
			setItem: (key, value) => localStorage.setItem(key, value),
			removeItem: (key) => localStorage.removeItem(key),
		},
	}, signal),
	views: pluginViewService,
	Preview: PluginPreview,
	getEnablementContext: getHostEnablementContext,
	registerMode: registerHostMode,
};

const localStorageStatePort = new TrustedJsStateStorage();
const NON_DISABLEABLE_PLUGIN_ID = "builtin.notification-center";

const trustedJsStatePort: TrustedJsStatePort = {
	get: (pluginId) => {
		const state = localStorageStatePort.get(pluginId);
		return state?.disabled && (pluginId === NON_DISABLEABLE_PLUGIN_ID || state.disabledReason === "missingDependency")
			? { ...state, disabled: false, disabledReason: undefined }
			: state;
	},
	set: (pluginId, state) =>
		localStorageStatePort.set(
			pluginId,
			pluginId === NON_DISABLEABLE_PLUGIN_ID
				? { ...state, disabled: false, disabledReason: undefined }
				: state,
		),
	remove: (pluginId) => localStorageStatePort.remove(pluginId),
};

/** Read-only state snapshot for management UI (enabled/crash accounting). */
export const getTrustedJsPluginState = (
	pluginId: string,
): TrustedJsPluginStateRecord | null => {
	try { return trustedJsStatePort.get(pluginId); }
	catch { return { crashes: 0, pending: false, disabled: true }; }
};

const isDesktop = (): boolean => Boolean(import.meta.env.TAURI_ENV_PLATFORM);

/** Desktop uses the same per-package consent gate as the browser. */
export const isDesktopTrustedJsEnabled = (): boolean => true;

/**
 * The shared trusted-js plugin host. Installed modules execute from verified
 * package Blobs. Artifact checks provide deployment
 * consistency, not a sandbox or publisher authentication; admitted code runs
 * with application-level power. Consent, package checks and crash recovery
 * still happen before and around import inside TrustedJsPluginService.
 */
export const trustedJsPluginService =
	new TrustedJsPluginService<TrustedJsHostV0>({
		importModule: (url) => import(/* @vite-ignore */ url),
		createScope: (pluginId) =>
			extensionRegistry.createScope({
				kind: "plugin",
				pluginId,
				runtime: "trusted-js",
				trusted: true,
			}),
		createHost: (context, entry) => createTrustedJsHost({
			...trustedJsHostPorts,
			executeCommand: async (id, args) => {
				const source = commandRegistry.sourceOf(id);
				const dependency = source?.kind === "builtin" ? undefined : getCommandDependency(entry, id, undefined, source?.pluginId);
				if (dependency) {
					const { id: pluginId, reason, version } = dependency;
					const message = i18n.t("pluginStore.dependencyUnavailable", "依赖不可用：{name}（{version}）", { name: pluginId, version });
					const openInstalled = reason === "disabled";
					const openDependency = () => {
						globalStore.set(pluginStoreDependencyAtom, openInstalled ? null : pluginId);
						globalStore.set(pluginStoreSectionAtom, openInstalled ? "installed" : "available");
						globalStore.set(pluginStoreDialogAtom, true);
					};
					toast.warn(createElement(
						"div",
						null,
						createElement("div", null, message),
						createElement("button", { type: "button", onClick: openDependency }, openInstalled
							? i18n.t("pluginStore.dependencyOpenInstalled", "打开插件管理")
							: i18n.t("pluginStore.dependencyOpenStore", "打开插件商店")),
					));
					throw new Error(message);
				}
				return trustedJsHostPorts.executeCommand(id, args);
			},
		}, { ...context, fileExtensions: entry.fileExtensions, networkDomains: entry.networkDomains, pluginIcon: entry.icon }),
		requestConsent: (request) => trustedJsConsentService.request(request),
		state: trustedJsStatePort,
		isDesktop,
		isDesktopTrustEnabled: isDesktopTrustedJsEnabled,
		warn: (message) => console.warn(message),
		checkDependencies: checkDependencyActivation,
		// Targets are required dependencies, so they are live before the overrider.
		resolveOverrides: (entry) =>
			resolveEntryOverrides(
				entry,
				(id): TrustedJsPluginEntry | undefined =>
					trustedJsPluginService.getEntry(id),
				(message) => console.warn(message),
			),
	});

/** Override conflicts caused by enables in this session, for the protected dialog. */
export const overrideConflictNotices = createOverrideConflictNotices(
	extensionRegistry.contributions.overrides,
	Date.now(),
);

const currentPlatform = (): "web" | "desktop" =>
	isDesktop() ? "desktop" : "web";

export const installedTrustedJsService = new InstalledTrustedJsService(
	new IndexedDbTrustedJsStorage(),
	trustedJsPluginService,
	(id) => pluginKvStorage.clear(id),
);

export async function installTrustedJsPackage(
	input: unknown,
	source: "user" | "dev" | "store" = "user",
	store?: import("$/kernel/extensions/installation-provenance").StoreInstallationProvenance,
	approvedConsentKey?: string,
) {
	const parsed = parseTrustedJsPackage(input);
	if (parsed.ok) {
		try { checkDependencyGraph(parsed.value.manifest); } catch (error) {
			return { ok: false as const, message: String(error instanceof Error ? error.message : error) };
		}
		const factory = FACTORY_TRUSTED_JS_PLUGINS.find(
			(p) => p.id === parsed.value.manifest.id,
		);
		if (
			source !== "dev" &&
			factory &&
			!semverGt(parsed.value.manifest.version, factory.version)
		)
			return {
				ok: false as const,
				message: "安装版本必须高于同名出厂插件版本",
			};
	}
	if (!parsed.ok || source === "dev") {
		const result = await installedTrustedJsService.install(input, source, store, approvedConsentKey);
		if (parsed.ok && source === "dev" && result.ok) {
			const { manifest, code } = parsed.value;
			try {
				const commands = findAudioMenuCommands(code, manifest);
				if (commands.length)
					window.alert(i18n.t("plugins.dev.audioMenuWarning",
						"开发插件 {name} 将音源命令注册到了菜单，正式打包时会被拒绝。请将这些命令保留为内部命令，并通过 audio.registerProvider 提供音源：{commands}",
						{ name: manifest.id, commands: commands.join("、") },
					));
			} catch (error) {
				// Diagnostics must not turn a successful development reload into a failure.
				console.warn("Audio menu inspection failed", manifest.id, error);
			}
		}
		return result;
	}
	const id = parsed.value.manifest.id;
	const pinned = isPinnedToFactory(id);
	setPinnedToFactory(id, false);
	try {
		const result = await installedTrustedJsService.install(input, source, store, approvedConsentKey);
		if (!result.ok) setPinnedToFactory(id, pinned);
		return result;
	} catch (error) {
		setPinnedToFactory(id, pinned);
		throw error;
	}
}

export async function uninstallTrustedJsPackage(id: string) {
	const pinned = isPinnedToFactory(id);
	setPinnedToFactory(id, true);
	try { await installedTrustedJsService.uninstall(id); }
	catch (error) { setPinnedToFactory(id, pinned); throw error; }
	const factory = FACTORY_TRUSTED_JS_PLUGINS.find((p) => p.id === id);
	if (factory) await trustedJsPluginService.load(factory);
}

const FACTORY_PIN_STORAGE_KEY = "amll-trusted-js-factory-pins-v0";

const readFactoryPins = (): string[] => {
	const raw = localStorage.getItem(FACTORY_PIN_STORAGE_KEY);
	if (raw === null) return [];
	const parsed = JSON.parse(raw);
	return Array.isArray(parsed)
		? parsed.filter((value): value is string => typeof value === "string")
		: [];
};

const writeFactoryPins = (pins: string[]): void => {
	localStorage.setItem(FACTORY_PIN_STORAGE_KEY, JSON.stringify(pins));
};

export const isPinnedToFactory = (pluginId: string): boolean =>
	readFactoryPins().includes(pluginId);

export const setPinnedToFactory = (pluginId: string, pinned: boolean): void => {
	const pins = new Set(readFactoryPins());
	if (pinned) pins.add(pluginId);
	else pins.delete(pluginId);
	writeFactoryPins([...pins]);
};

registerDependencySource("trusted-js", () => {
	const entries = new Map(FACTORY_TRUSTED_JS_PLUGINS.map((entry) => [entry.id, entry]));
	for (const record of installedTrustedJsService.list()) {
		if (!isPinnedToFactory(record.id) || record.source === "dev") entries.set(record.id, installedTrustedJsService.entry(record.id)!);
	}
	for (const live of trustedJsPluginService.getLoaded()) entries.set(live.id, trustedJsPluginService.getEntry(live.id)!);
	return [...entries.values()].map((entry) => {
		const state = getTrustedJsPluginState(entry.id);
		return { ...entry, enabled: !state?.disabled && (state?.crashes ?? 0) < 3, ready: trustedJsPluginService.isLoaded(entry.id) };
	});
});

const resolveCurrentLoadPlan = async (options?: {
	refresh?: boolean;
}): Promise<TrustedJsLoadResolution> => {
	const catalog = await loadRemotePluginCatalog(options);
	return resolveTrustedJsLoadPlan({
		factory: FACTORY_TRUSTED_JS_PLUGINS,
		catalog: catalog?.plugins ?? [],
		installed: installedTrustedJsService.list().flatMap((record) => {
			const entry = installedTrustedJsService.entry(record.id);
			return entry ? [entry] : [];
		}),
		platform: currentPlatform(),
		desktopRemoteAllowed: isDesktopTrustedJsEnabled(),
		isPinnedToFactory,
	});
};

/**
 * Loads a plan item, falling back to the factory copy when a shadowing
 * remote load fails for any reason — a bad store artifact must never leave
 * the user without the factory feature.
 */
const loadPlanItem = async (item: TrustedJsLoadPlanItem): Promise<void> => {
	const result = await trustedJsPluginService.load(item.entry);
	if (result.ok || result.reason === "missing-dependency") return;
	if (result.reason !== "consent-declined")
		console.warn(
			`[trusted-js] ${item.entry.id} not loaded (${result.reason}): ${result.message}`,
		);
	if (item.fallback && !trustedJsPluginService.isLoaded(item.fallback.id)) {
		const fallback = await trustedJsPluginService.load(item.fallback);
		if (!fallback.ok)
			console.warn(
				`[trusted-js] ${item.fallback.id} factory fallback failed (${fallback.reason}): ${fallback.message}`,
			);
	}
};

/**
 * Startup: factory plugins load immediately so bundled features never wait
 * on the network, then restored installed packages can shadow factory copies.
 * Catalogs only advertise updates; downloading and consent happen at install.
 * Theme shelf entries are handled by the store UI, not at startup.
 */
let dependencyRefreshScheduled = false;
let startupComplete = false;

export function scheduleDependencyRefresh(): void {
	if (!startupComplete || dependencyRefreshScheduled) return;
	dependencyRefreshScheduled = true;
	setTimeout(() => {
		dependencyRefreshScheduled = false;
		void installedTrustedJsService.refreshDependencies().catch((error) => {
			console.warn("Plugin dependency refresh failed", error);
		});
	}, 0);
}

trustedJsPluginService.subscribe(scheduleDependencyRefresh);
installedTrustedJsService.subscribe(scheduleDependencyRefresh);

export async function initializeTrustedJsPlugins(): Promise<void> {
	try {
		await loadStartupPlugins();
	} finally {
		startupComplete = true;
		scheduleDependencyRefresh();
	}
}

async function loadStartupPlugins(): Promise<void> {
	try {
		try {
			await installedTrustedJsService.restore();
		} catch (error) {
			console.warn("Installed JS restore failed", error);
		}
		for (const entry of dependencyOrder(FACTORY_TRUSTED_JS_PLUGINS)) {
			const result = await trustedJsPluginService.load(entry);
			if (!result.ok)
				console.warn(
					`[trusted-js] factory plugin ${entry.id} not loaded (${result.reason}): ${result.message}`,
				);
		}
	} finally {
		markFactoryPluginsLoaded();
	}
	const { plan } = await resolveCurrentLoadPlan();
	for (const { item } of dependencyOrder(plan.map((item) => ({ ...item.entry, item })), (id) => !getTrustedJsPluginState(id)?.disabled)) {
		if (item.origin === "factory") continue; // already live (or intentionally rejected)
		if (item.fallback && trustedJsPluginService.isLoaded(item.fallback.id))
			await trustedJsPluginService.unload(item.fallback.id);
		await loadPlanItem(item);
	}
}

let markFactoryPluginsLoaded!: () => void;
/**
 * Settles once every factory plugin has had its activation attempt (the
 * catalog/network pass is not awaited). Startup file opens wait on it so a
 * bundled format provider such as LRC is registered first.
 */
export const factoryPluginsLoaded = new Promise<void>((resolve) => {
	markFactoryPluginsLoaded = resolve;
});

/** Store page data: per-factory-plugin update/pin state from the catalog. */
export async function getTrustedJsUpdateStates(options?: {
	refresh?: boolean;
}): Promise<TrustedJsFactoryUpdateState[]> {
	const { updates } = await resolveCurrentLoadPlan(options);
	return updates;
}

/**
 * Store page action ("uninstall the update"): pin the factory copy so the
 * catalog stops shadowing it, then swap the live instance back.
 */
export async function revertTrustedJsToFactory(
	pluginId: string,
): Promise<void> {
	installedTrustedJsService.discardDevelopment(pluginId);
	setPinnedToFactory(pluginId, true);
	await reloadTrustedJsPlugin(pluginId);
}

/**
 * Re-resolves one plugin id against the current plan and swaps the live
 * instance to whatever the plan says (factory or remote). Also used after
 * re-enabling a disabled plugin.
 */
export async function reloadTrustedJsPlugin(pluginId: string): Promise<void> {
	const development = installedTrustedJsService
		.list()
		.find((record) => record.id === pluginId && record.source === "dev");
	if (development) {
		const entry = installedTrustedJsService.entry(pluginId);
		await trustedJsPluginService.unload(pluginId);
		if (entry) await trustedJsPluginService.load(entry);
		return;
	}
	const { plan } = await resolveCurrentLoadPlan();
	const item = plan.find((candidate) => candidate.entry.id === pluginId);
	if (trustedJsPluginService.isLoaded(pluginId))
		await trustedJsPluginService.unload(pluginId);
	if (item) {
		await loadPlanItem(item);
		return;
	}
	// No installed or factory package: nothing to load.
}
