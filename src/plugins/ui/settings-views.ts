import { useSyncExternalStore } from "react";
import { extensionRegistry } from "../adapters/extension-host";

const subscribe = (listener: () => void) => {
	const subscription = extensionRegistry.contributions.subscribe(listener);
	return () => subscription.dispose();
};
let revision = -1;
let snapshot = extensionRegistry.contributions.getTrustedViews("settings-view");
const getSnapshot = () => {
	const next = extensionRegistry.contributions.getRevision();
	if (revision !== next) {
		revision = next;
		snapshot = extensionRegistry.contributions.getTrustedViews("settings-view");
	}
	return snapshot;
};
export const useSettingsViews = () =>
	useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
