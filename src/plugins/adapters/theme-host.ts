import { installedDependencyNodes, checkDependencyActivation, dependencyGraphError, registerDependencySource } from "../trusted/dependency-context";
import { ThemeService } from "$/kernel/theme";
import { IndexedDbThemePackageStorage } from "$/platform/storage/IndexedDbThemePackageStorage";
import { BrowserThemeAssetUrlAdapter } from "$/platform/theme/BrowserThemeAssetUrlAdapter";
import { DomThemeStyleAdapter } from "$/platform/theme/DomThemeStyleAdapter";
import { BUILTIN_THEME_PACKAGES } from "../builtin/themes";

const themePackageStorage = new IndexedDbThemePackageStorage();

/**
 * Host wiring for the theme system: kernel service + browser adapters.
 * The service is created eagerly so built-in themes are registered before
 * ThemeHost calls initialize() on mount. Installed packages persist in
 * IndexedDB (the legacy localStorage JSON is migrated on first hydrate).
 */
export const themeService = new ThemeService({
	targetParts: (id) => {
		const target = installedDependencyNodes().find((node) => node.id === id);
		return target && (target.contributes?.themeParts ?? []);
	},
	checkDependencies: checkDependencyActivation,
	checkDependencyGraph: dependencyGraphError,
	storage: {
		get: (key) => localStorage.getItem(key),
		set: (key, value) => localStorage.setItem(key, value),
		remove: (key) => localStorage.removeItem(key),
	},
	styles: new DomThemeStyleAdapter(),
	assets: new BrowserThemeAssetUrlAdapter(),
	packageStore: {
		loadAll: () => themePackageStorage.loadAll(),
		save: (id, pkg, metadata) => themePackageStorage.save(id, pkg, metadata),
		remove: (id) => themePackageStorage.remove(id),
	},
	warn: (message) => console.warn(`[theme] ${message}`),
});

for (const themePackage of BUILTIN_THEME_PACKAGES) {
	const result = themeService.registerBuiltinTheme(themePackage);
	if (!result.ok)
		console.error("[theme] built-in theme failed validation", result.issues);
}

registerDependencySource("theme", () => themeService.dependencyNodes());
