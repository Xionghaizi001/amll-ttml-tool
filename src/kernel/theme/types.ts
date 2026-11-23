import type {
	ThemePackageAssetV0,
	ThemePluginManifest,
	ThemePackageV0,
	ThemeSurfaceNameV0,
} from "@amll-ttml-tool/plugin-api";
import type { StoreInstallationProvenance } from "../extensions/installation-provenance";

/** Synchronous key-value persistence; the platform adapter owns the store. */
export interface ThemeKeyValueStorePort {
	get(key: string): string | null;
	set(key: string, value: string): void;
	remove(key: string): void;
}

/**
 * Which flag-gated bridges are active. The adapter mirrors these as
 * attributes on the document root so the static bridge CSS in index.css
 * only applies when a theme or the user actually set the token.
 */
export interface ThemeStyleFlags {
	accent: boolean;
	/** camelCase surface names from THEME_SURFACE_NAMES_V0. */
	surfaces: readonly ThemeSurfaceNameV0[];
}

/**
 * Style injection sink. The adapter is responsible for wrapping the CSS in
 * the amll.theme / amll.user cascade layers so user overrides always win.
 */
export interface ThemeStyleSinkPort {
	setThemeCss(css: string): void;
	setUserCss(css: string): void;
	setFlags(flags: ThemeStyleFlags): void;
}

/** Turns packaged binary assets into local URLs (Blob URLs in the browser). */
export interface ThemeAssetUrlPort {
	create(asset: ThemePackageAssetV0): string;
	revoke(url: string): void;
}

/**
 * A user-picked background image for one surface. The URL is a host-created
 * local object URL — never plugin- or network-supplied — and the scrim is
 * the user-selected overlay, initially set to the host default.
 */
export interface UserSurfaceImage {
	url: string;
	scrim?: string;
	/** User-selected image opacity, independently of the overlay. */
	opacity?: number;
}

export interface ThemeServicePorts {
	targetParts?(pluginId: string): readonly string[] | undefined;
	checkDependencies?(manifest: ThemePluginManifest): string | null;
	checkDependencyGraph?(manifest: ThemePluginManifest): string | null;
	storage: ThemeKeyValueStorePort;
	styles: ThemeStyleSinkPort;
	assets: ThemeAssetUrlPort;
	/**
	 * Async persistence for installed theme packages (IndexedDB in the
	 * browser). When present, installed packages live here instead of the
	 * legacy synchronous store; hydrateInstalledThemes() migrates the old
	 * localStorage JSON once and removes it. When absent, the legacy
	 * synchronous behavior is kept (used by existing tests).
	 */
	packageStore?: ThemePackageStorePort;
	warn?: (message: string) => void;
}

export interface ThemePackageStorePort {
	loadAll(): Promise<
		({ id: string; pkg: unknown } & ThemeInstallationMetadata)[]
	>;
	save(
		id: string,
		pkg: unknown,
		metadata?: ThemeInstallationMetadata,
	): Promise<void>;
	remove(id: string): Promise<void>;
}

export interface ThemeInstallationMetadata {
	store?: StoreInstallationProvenance;
	installedAt?: number;
	/** Last install/update of the package; absent on records written before it existed. */
	updatedAt?: number;
}

export type ThemeSource = "builtin" | "installed";

export interface ThemeSummary extends ThemeInstallationMetadata {
	scope?: string;
	disabledByDependency?: string;
	id: string;
	name: string;
	version: string;
	description?: string;
	author?: string;
	homepage?: string;
	appearance: "light" | "dark" | "both";
	source: ThemeSource;
}

export type SafeModeReason = "user" | "crash" | "forced" | null;

export interface ThemeServiceState {
	/** Session counter for cancelling pending image restoration after a reset. */
	userSurfaceImageResetVersion: number;
	/** Compatibility: the global theme only. */
	activeThemeId: string | null;
	activeThemeIds: readonly string[];
	conflict: {
		scope: string;
		previousId: string;
		nextId: string;
		previousName: string;
		nextName: string;
	} | null;
	previewThemeId: string | null;
	safeMode: boolean;
	safeModeReason: SafeModeReason;
	hasUserOverrides: boolean;
	accentActive: boolean;
	activeSurfaces: readonly ThemeSurfaceNameV0[];
	userSurfaceImages: Readonly<
		Partial<Record<ThemeSurfaceNameV0, UserSurfaceImage>>
	>;
}

export interface RegisteredTheme extends ThemeInstallationMetadata {
	pkg: ThemePackageV0;
	source: ThemeSource;
}
