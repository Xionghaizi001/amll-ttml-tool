import { type ComponentType, useSyncExternalStore } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { useTranslation } from "react-i18next";
import { extensionRegistry } from "$/plugins/adapters/extension-host";
import { localizeText } from "$/plugins/ui/localize";
import { RibbonSection } from "./common";

const registry = extensionRegistry.contributions;
const subscribe = (listener: () => void) => {
	const subscription = registry.subscribe(listener);
	return () => subscription.dispose();
};
const getRevision = () => registry.getRevision();

export function PluginRibbonSections({ viewId }: { viewId: string }) {
	const { i18n } = useTranslation();
	useSyncExternalStore(subscribe, getRevision, getRevision);
	return registry
		.getTrustedViews(`${viewId}-ribbon`)
		.map(({ id, title, view, owner }) => {
			const View = view as ComponentType;
			return (
				<ErrorBoundary key={id} fallback={null}>
					<RibbonSection label={localizeText(title, i18n.language)}>
						<div
							data-amll-plugin-scope={
								owner.kind === "plugin" ? owner.pluginId : owner.id
							}
						>
							<View />
						</div>
					</RibbonSection>
				</ErrorBoundary>
			);
		});
}
