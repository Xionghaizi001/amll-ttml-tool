import { PLUGIN_API_VERSION } from "@amll-ttml-tool/plugin-api";
import type { ExtensionScope } from "$/kernel/extensions";
import { dependencyOrder, type DependencyNode } from "./dependencies";

/** Consecutive failed loads/activations before a plugin stays disabled. */
export const TRUSTED_JS_CRASH_AUTO_DISABLE_THRESHOLD = 3;

/**
 * Catalog-shaped input for one trusted-js module load. Deliberately a plain
 * subset of RemotePluginCatalogEntryV0 so bundled (factory) plugins and the
 * remote catalog feed the same gate.
 */
export interface TrustedJsPluginEntry extends DependencyNode {
	/** Embedded PNG icon; no remote fetch. */
	icon?: string;
	contributes?: import("@amll-ttml-tool/plugin-api").FunctionContributions;
	name: string;
	description?: string;
	author?: string;
	homepage?: string;
	networkDomains?: string[];
	fileExtensions?: string[];
	apiVersion: number;
	capabilities?: import("@amll-ttml-tool/plugin-api").Capability[];
	/** Source label; remote URLs are never imported directly. */
	entry: string;
	/** First-party source label; remote entries still require user consent. */
	firstParty?: boolean;
	/**
	 * Bundled (factory) module loader. When present the module is compiled
	 * into the application bundle. Factory modules are the only trusted-js
	 * source that skips remote origin and consent gates; a desktop build must
	 * not lose its factory plugins. Crash accounting still applies.
	 */
	loadModule?: () => Promise<unknown>;
	/** Host-created installed source; still subject to desktop and consent gates. */
	moduleBlob?: Blob;
	consentKey?: string;
	providerName?: string;
	beforeImport?: () => Promise<void>;
	/** Development consent and crash accounting stay in this session. */
	development?: boolean;
	/** Merged `contributes.strings` table (`resolvePluginStrings`) for `host.i18n`. */
	strings?: Record<string, import("@amll-ttml-tool/plugin-api").LocalizedText>;
	overrides?: import("@amll-ttml-tool/plugin-api").PluginOverrideV0[];
	/** Validated package resources; override payloads are resolved from here at activation. */
	resources?: import("@amll-ttml-tool/plugin-api").PackageResourcesV0;
}

/**
 * Activation contract handed to a module's activate(). The SDK's public
 * `TrustedJsActivationContextV0` is this shape with THost = TrustedJsHostV0;
 * the loader stays generic so the gate itself never depends on the SDK.
 */
export interface TrustedJsActivationContext<THost> {
	pluginId: string;
	host: THost;
	/** Aborted on unload, disable and crash-disable; in-flight async work must stop. */
	signal: AbortSignal;
}

type TrustedJsCleanup = () => void | Promise<void>;

// biome-ignore lint/suspicious/noConfusingVoidType: plain `activate(): void` plugins are valid
type TrustedJsActivateResult = TrustedJsCleanup | undefined | void;

type TrustedJsActivateReturn =
	| TrustedJsActivateResult
	| Promise<TrustedJsActivateResult>;

export interface TrustedJsPluginModule<THost> {
	activate(context: TrustedJsActivationContext<THost>): TrustedJsActivateReturn;
}

/** Persisted per-plugin loader state (consent, crash accounting). */
export interface TrustedJsPluginStateRecord {
	consented?: boolean;
	consentKey?: string;
	crashes: number;
	/**
	 * Crash marker (theme-system pattern): set before plugin code runs,
	 * cleared once the host confirms a stable startup. A marker still present
	 * at the next load means the previous session died with this plugin live.
	 */
	pending: boolean;
	disabled?: boolean;
	disabledReason?: "user" | "missingDependency";
	/**
	 * Last user enable, else first activation. Orders this plugin's overrides
	 * so the last enabled overrider wins across restarts and load order.
	 */
	enabledAt?: number;
}

export interface TrustedJsStatePort {
	get(pluginId: string): TrustedJsPluginStateRecord | null;
	set(pluginId: string, record: TrustedJsPluginStateRecord): void;
	remove(pluginId: string): void;
}

export interface TrustedJsConsentRequest {
	capabilities?: TrustedJsPluginEntry["capabilities"];
	providerName?: string;
	pluginId: string;
	name: string;
	version: string;
	description?: string;
	author?: string;
	homepage?: string;
	networkDomains?: string[];
	/** Drives the honest wording: desktop consent must mention system risk. */
	tier: "browser" | "desktop";
	/** Host-prepared batch; themes are confirmation-only, never code consent. */
	items?: { pluginId: string; name: string; version: string; channel: "trusted-js" | "theme"; providerName: string }[];
}

/** Per-plugin host surface plus the disposal of whatever the host itself owns. */
export interface TrustedJsHostHandle<THost> {
	host: THost;
	dispose(): void;
}

export interface TrustedJsLoaderPorts<THost> {
	importModule(url: string): Promise<unknown>;
	createScope(pluginId: string): ExtensionScope;
	/** Builds the plugin's host API over its scope; called once per successful gate pass. */
	createHost(context: {
		pluginId: string;
		scope: ExtensionScope;
		signal: AbortSignal;
		strings?: TrustedJsPluginEntry["strings"];
		capabilities?: TrustedJsPluginEntry["capabilities"];
		development?: boolean;
	}, entry: TrustedJsPluginEntry): TrustedJsHostHandle<THost>;
	requestConsent(request: TrustedJsConsentRequest): Promise<boolean>;
	state: TrustedJsStatePort;
	isDesktop(): boolean;
	/** Desktop trusted-js runtime consent gate; default off per trust model. */
	isDesktopTrustEnabled(): boolean;
	warn?(message: string): void;
	/** Returns a stable reason before any plugin bytes are imported. */
	checkDependencies?(entry: TrustedJsPluginEntry): string | null;
	/** Whitelist-filtered overrides the entry applies to its (already live) targets. */
	resolveOverrides?(
		entry: TrustedJsPluginEntry,
	): Parameters<ExtensionScope["registerOverride"]>[0][];
}

export type TrustedJsLoadRejection =
	| "already-loaded"
	| "load-cancelled"
	| "api-version"
	| "artifact-required"
	| "desktop-disabled"
	| "user-disabled"
	| "crash-disabled"
	| "consent-declined"
	| "invalid-module"
	| "missing-dependency"
	| "activation-failed";

export type TrustedJsLoadResult =
	| { ok: true }
	| { ok: false; reason: TrustedJsLoadRejection; message: string };

export type TrustedJsPluginStatus = "active" | "crash-disabled" | "disabled";

export interface TrustedJsPluginSummary {
	id: string;
	name: string;
	version: string;
	author?: string;
	homepage?: string;
	firstParty: boolean;
	/** True when the live instance came from the bundled (factory) module. */
	bundled: boolean;
}

interface LoadedInstance<THost> {
	entry: TrustedJsPluginEntry;
	scope: ExtensionScope;
	hostHandle: TrustedJsHostHandle<THost>;
	abort: AbortController;
	cleanup: TrustedJsCleanup | null;
	objectUrl: string | null;
}

const rejected = (
	reason: TrustedJsLoadRejection,
	message: string,
): TrustedJsLoadResult => ({ ok: false, reason, message });

const resolveModule = <THost>(
	moduleExports: unknown,
): TrustedJsPluginModule<THost> | null => {
	const candidates = [
		moduleExports,
		(moduleExports as { default?: unknown } | null)?.default,
	];
	for (const candidate of candidates) {
		if (
			typeof candidate === "object" &&
			candidate !== null &&
			typeof (candidate as { activate?: unknown }).activate === "function"
		)
			return candidate as TrustedJsPluginModule<THost>;
	}
	return null;
};

/**
 * The single trusted-js load gate. Every path that turns remote or bundled
 * JavaScript into a trusted extension scope goes through load(): validated
 * package bytes, API version negotiation, the desktop consent gate, honest
 * consent, then the crash-marker guarded import/activate. There is no second
 * loader; nothing else may create trusted plugin scopes for remote code.
 *
 * Everything here protects the moment BEFORE code runs — once imported, a
 * trusted-js module has application-level power by definition (that is the
 * tier's contract), so failures afterwards are availability concerns
 * (crash accounting, scope disposal), not containment.
 */
export class TrustedJsPluginService<THost> {
	private readonly instances = new Map<string, LoadedInstance<THost>>();
	private readonly loading = new Map<
		string,
		{ abort: AbortController; cancelled: boolean }
	>();
	private readonly waitingForDependencies = new Map<string, TrustedJsPluginEntry>();
	private readonly listeners = new Set<() => void>();
	private startupStable = false;
	private lastEnabledAt = 0;
	private readonly developmentStates = new Map<
		string,
		TrustedJsPluginStateRecord
	>();

	constructor(private readonly ports: TrustedJsLoaderPorts<THost>) {}

	getLoaded(): TrustedJsPluginSummary[] {
		return [...this.instances.values()].map(({ entry }) => ({
			id: entry.id,
			name: entry.name,
			version: entry.version,
			author: entry.author,
			homepage: entry.homepage,
			firstParty: entry.firstParty === true,
			bundled: typeof entry.loadModule === "function",
		}));
	}

	isLoaded(pluginId: string): boolean {
		return this.instances.has(pluginId);
	}

	getEntry(pluginId: string): TrustedJsPluginEntry | undefined {
		return this.instances.get(pluginId)?.entry;
	}

	getConsent(
		pluginId: string,
	): Pick<TrustedJsPluginStateRecord, "consented" | "consentKey"> {
		const state = this.ports.state.get(pluginId);
		return { consented: state?.consented, consentKey: state?.consentKey };
	}

	/** Host transaction snapshot: restore state and the prior live instance, not KV. */
	checkpoint(pluginId: string): () => Promise<void> {
		const current = this.getEntry(pluginId) ?? this.waitingForDependencies.get(pluginId);
		// Installation hooks belong to a single attempt, never replay them on rollback.
		const entry = current ? { ...current, beforeImport: undefined } : undefined;
		const state = this.ports.state.get(pluginId);
		const saved = state ? { ...state, pending: false } : null;
		const development = this.developmentStates.get(pluginId);
		const savedDevelopment = development ? { ...development } : null;
		return async () => {
			await this.unload(pluginId);
			if (saved) this.ports.state.set(pluginId, { ...saved });
			else this.ports.state.remove(pluginId);
			if (savedDevelopment) this.developmentStates.set(pluginId, { ...savedDevelopment });
			else this.developmentStates.delete(pluginId);
			if (entry) {
				const result = await this.load(entry);
				if (!result.ok && result.reason !== "missing-dependency")
					throw new Error(`Restore ${pluginId}: ${result.message}`);
			}
			this.emitChange();
		};
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async load(entry: TrustedJsPluginEntry, approvedConsentKey?: string): Promise<TrustedJsLoadResult> {
		if (this.instances.has(entry.id) || this.loading.has(entry.id))
			return rejected(
				"already-loaded",
				`Plugin ${entry.id} is already loaded or loading`,
			);
		this.waitingForDependencies.delete(entry.id);
		const abort = new AbortController();
		const operation = { abort, cancelled: false };
		this.loading.set(entry.id, operation);
		try {
			return await this.loadEntry(entry, abort, approvedConsentKey);
		} catch (error) {
			if (operation.cancelled)
				return rejected("load-cancelled", `Plugin ${entry.id} load was cancelled`);
			throw error;
		} finally {
			this.loading.delete(entry.id);
		}
	}

	private async loadEntry(
		entry: TrustedJsPluginEntry,
		abort: AbortController,
		approvedConsentKey?: string,
	): Promise<TrustedJsLoadResult> {
		if (entry.apiVersion !== PLUGIN_API_VERSION)
			return rejected(
				"api-version",
				`Plugin ${entry.id} targets api version ${entry.apiVersion}, host supports ${PLUGIN_API_VERSION}`,
			);
		const dependencyError = this.ports.checkDependencies?.(entry);
		if (dependencyError) {
			if (!entry.beforeImport && !this.ports.state.get(entry.id)?.disabled)
				this.waitForDependencies(entry);
			return rejected("missing-dependency", dependencyError);
		}
		const bundled = typeof entry.loadModule === "function";
		let url: string | null = null;
		if (!bundled) {
			if (!entry.moduleBlob)
				return rejected(
					"artifact-required",
					`Plugin ${entry.id} must be installed from a verified ZIP/JSON package; bare modules are unsupported`,
				);
			if (this.ports.isDesktop() && !this.ports.isDesktopTrustEnabled())
				return rejected(
					"desktop-disabled",
					"请在插件商店 → 桌面端开启“允许加载远程 JS 插件”后重试本地安装",
				);
		}

		const statePort: TrustedJsStatePort = entry.development
			? {
					get: (id) => this.developmentStates.get(id) ?? null,
					set: (id, value) => {
						this.developmentStates.set(id, value);
					},
					remove: (id) => {
						this.developmentStates.delete(id);
					},
				}
			: this.ports.state;
		if (entry.development && this.ports.state.get(entry.id)?.disabled)
			return rejected("user-disabled", `Plugin ${entry.id} is disabled`);
		const state = { ...(statePort.get(entry.id) ?? {
			crashes: 0,
			pending: false,
		}) };
		if (state.pending) {
			// The previous session died while this plugin was live.
			state.pending = false;
			if (!entry.development) state.crashes += 1;
			statePort.set(entry.id, state);
			this.ports.warn?.(
				`[trusted-js] ${entry.id}: previous session ended abnormally (${state.crashes} consecutive failures)`,
			);
		}
		if (state.disabled)
			return rejected("user-disabled", `Plugin ${entry.id} is disabled`);
		if (state.crashes >= TRUSTED_JS_CRASH_AUTO_DISABLE_THRESHOLD)
			return rejected(
				"crash-disabled",
				`Plugin ${entry.id} was disabled after ${state.crashes} consecutive failures`,
			);

		if (
			!bundled &&
			(state.consented !== true || state.consentKey !== entry.consentKey)
		) {
			const approved = (approvedConsentKey !== undefined && approvedConsentKey === entry.consentKey) || await this.ports.requestConsent({
				pluginId: entry.id,
				name: entry.name,
				version: entry.version,
				description: entry.development
					? `${entry.description ?? ""}\n开发模式与正式 JS 插件权限相同，不在沙箱中运行，可访问和修改应用数据及使用当前登录态。授权后，本会话内同一插件的源码修改将自动执行，无需逐次确认；数据修改不会随会话结束自动撤销。`
					: entry.description,
				author: entry.author,
				homepage: entry.homepage,
				providerName: entry.providerName,
				networkDomains: entry.networkDomains,
				capabilities: entry.capabilities,
				tier: this.ports.isDesktop() ? "desktop" : "browser",
			});
			abort.signal.throwIfAborted();
			if (!approved)
				return rejected(
					"consent-declined",
					`Consent for plugin ${entry.id} was declined`,
				);
			state.consented = true;
			state.consentKey = entry.consentKey;
			statePort.set(entry.id, state);
		}

		// Marker down before any plugin code runs; a session-killing crash
		// during import/activate is charged to this plugin on the next boot.
		state.pending = !entry.development;
		state.enabledAt ??= Math.max(Date.now(), this.lastEnabledAt + 1);
		this.lastEnabledAt = Math.max(this.lastEnabledAt, state.enabledAt);
		statePort.set(entry.id, state);
		let scope: ExtensionScope | null = null;
		let hostHandle: TrustedJsHostHandle<THost> | null = null;
		let objectUrl: string | null = null;
		let activationCleanup: TrustedJsCleanup | null = null;
		try {
			await entry.beforeImport?.();
			abort.signal.throwIfAborted();
			if (entry.moduleBlob) {
				const blob = entry.development
					? new Blob([entry.moduleBlob, `\n//# sourceURL=amll-plugin:///${encodeURIComponent(entry.id)}/module.js\n`], { type: "text/javascript" })
					: entry.moduleBlob;
				objectUrl = URL.createObjectURL(blob);
				url = objectUrl;
			}
			const moduleExports = bundled
				? await entry.loadModule?.()
				: await this.ports.importModule(url as string);
			abort.signal.throwIfAborted();
			const module = resolveModule<THost>(moduleExports);
			if (module === null)
				throw new TrustedJsInvalidModuleError(
					`Plugin ${entry.id} module does not export an activate() function`,
				);
			scope = this.ports.createScope(entry.id);
			// Owned by this scope: disable, unload or a failed activation reverts them.
			for (const override of this.ports.resolveOverrides?.(entry) ?? [])
				scope.registerOverride({ ...override, enabledAt: state.enabledAt });
			hostHandle = this.ports.createHost({
				pluginId: entry.id,
				scope,
				signal: abort.signal,
				strings: entry.strings,
				capabilities: entry.capabilities,
				development: entry.development,
			}, entry);
			const cleanup = await module.activate({
				pluginId: entry.id,
				host: hostHandle.host,
				signal: abort.signal,
			});
			activationCleanup = typeof cleanup === "function" ? cleanup : null;
			abort.signal.throwIfAborted();
			if (this.startupStable) state.crashes = 0;
			state.pending = !entry.development && !this.startupStable;
			statePort.set(entry.id, state);
			this.instances.set(entry.id, {
				entry: { ...entry, beforeImport: undefined },
				scope,
				hostHandle,
				abort,
				cleanup: typeof cleanup === "function" ? cleanup : null,
				objectUrl,
			});
			this.emitChange();
			return { ok: true };
		} catch (error) {
			// A failed activation is a disable: in-flight async work stops, then
			// host subscriptions and registry contributions go.
			abort.abort();
			try { await activationCleanup?.(); } catch (cleanupError) {
				this.ports.warn?.(`[trusted-js] ${entry.id} cleanup failed: ${String(cleanupError)}`);
			}
			if (objectUrl) URL.revokeObjectURL(objectUrl);
			hostHandle?.dispose();
			scope?.dispose();
			if (this.loading.get(entry.id)?.cancelled) throw error;
			state.pending = false;
			if (!entry.development) state.crashes += 1;
			try { statePort.set(entry.id, state); } catch (storageError) {
				throw new AggregateError([error, storageError], `Plugin ${entry.id}: activation/state persistence failed`);
			}
			const message = String(error instanceof Error ? error.message : error);
			this.ports.warn?.(`[trusted-js] ${entry.id} failed to load: ${message}`);
			if (state.crashes >= TRUSTED_JS_CRASH_AUTO_DISABLE_THRESHOLD)
				this.ports.warn?.(
					`[trusted-js] ${entry.id} auto-disabled after ${state.crashes} consecutive failures`,
				);
			return rejected(
				error instanceof TrustedJsInvalidModuleError
					? "invalid-module"
					: "activation-failed",
				message,
			);
		}
	}

	/**
	 * Host mount reached a stable point: clear every live plugin's crash
	 * marker and reset its failure count. Loads after this point clear their
	 * marker immediately on successful activation.
	 */
	confirmStartupStable(): void {
		this.startupStable = true;
		for (const [pluginId, instance] of this.instances) {
			if (instance.entry.development) continue;
			const state = this.ports.state.get(pluginId);
			if (!state || (!state.pending && state.crashes === 0)) continue;
			this.ports.state.set(pluginId, {
				...state,
				pending: false,
				crashes: 0,
			});
		}
	}

	async unload(pluginId: string): Promise<void> {
		this.waitingForDependencies.delete(pluginId);
		const loading = this.loading.get(pluginId);
		if (loading) {
			loading.cancelled = true;
			loading.abort.abort();
			const state = this.ports.state.get(pluginId);
			if (state?.pending)
				this.ports.state.set(pluginId, { ...state, pending: false });
		}
		const instance = this.instances.get(pluginId);
		if (!instance) return;
		const state = this.ports.state.get(pluginId);
		if (!instance.entry.development && state?.pending)
			this.ports.state.set(pluginId, { ...state, pending: false });
		this.instances.delete(pluginId);
		// Order: abort (async handlers observe cancellation) -> plugin cleanup ->
		// host-owned subscriptions -> registry scope (commands, menus, views).
		instance.abort.abort();
		try {
			await instance.cleanup?.();
		} catch (error) {
			this.ports.warn?.(
				`[trusted-js] ${pluginId} cleanup threw: ${String(error)}`,
			);
		}
		instance.hostHandle.dispose();
		instance.scope.dispose();
		if (instance.objectUrl) URL.revokeObjectURL(instance.objectUrl);
		this.emitChange();
	}

	async unloadAll(): Promise<void> {
		for (const pluginId of new Set([
			...this.loading.keys(),
			...this.instances.keys(),
		]))
			await this.unload(pluginId);
	}

	waitForDependencies(entry: TrustedJsPluginEntry): void {
		this.waitingForDependencies.set(entry.id, { ...entry, beforeImport: undefined });
	}

	async refreshDependencies(): Promise<void> {
		const check = this.ports.checkDependencies;
		if (!check) return;
		for (const { entry } of this.instances.values()) {
			if (!entry.dependencies?.length || !check(entry)) continue;
			await this.unload(entry.id);
			if (!this.instances.has(entry.id) && !this.loading.has(entry.id) && !this.ports.state.get(entry.id)?.disabled)
				this.waitForDependencies(entry);
		}

		for (const entry of dependencyOrder([...this.waitingForDependencies.values()])) {
			if (this.waitingForDependencies.get(entry.id) !== entry || this.loading.has(entry.id) || check(entry)) continue;
			const result = await this.load(entry);
			if (!result.ok && result.reason !== "consent-declined")
				this.ports.warn?.(`[trusted-js] ${entry.id} not loaded (${result.reason}): ${result.message}`);
		}
	}

	/** User toggle; disabling also unloads a live instance. */
	async setEnabled(pluginId: string, enabled: boolean): Promise<void> {
		const state = this.ports.state.get(pluginId) ?? {
			crashes: 0,
			pending: false,
		};
		// Same-millisecond enables and clock rollback must not tie after restart.
		if (enabled)
			this.lastEnabledAt = Math.max(
				Date.now(),
				this.lastEnabledAt + 1,
				(state.enabledAt ?? 0) + 1,
			);
		this.ports.state.set(pluginId, {
			...state,
			disabled: !enabled,
			...(!enabled ? { pending: false } : {}),
		disabledReason: enabled ? undefined : "user",
			...(enabled ? { crashes: 0, enabledAt: this.lastEnabledAt } : {}),
		});
		const developmentState = this.developmentStates.get(pluginId);
		if (enabled && developmentState)
			developmentState.enabledAt = this.lastEnabledAt;
		if (!enabled) await this.unload(pluginId);
		this.emitChange();
	}

	/** Clears crash-disable so the next load may try again. */
	resetFailures(pluginId: string): void {
		const state = this.ports.state.get(pluginId);
		if (!state) return;
		this.ports.state.set(pluginId, { ...state, crashes: 0, pending: false });
	}

	/** Forgets consent and failure history (uninstall semantics). */
	forget(pluginId: string): void {
		this.developmentStates.delete(pluginId);
		this.ports.state.remove(pluginId);
	}

	private emitChange(): void {
		for (const listener of [...this.listeners]) listener();
	}
}

class TrustedJsInvalidModuleError extends Error {}
