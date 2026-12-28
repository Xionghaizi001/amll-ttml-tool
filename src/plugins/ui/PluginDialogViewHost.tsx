import { Dialog } from "@radix-ui/themes";
import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { formWidths } from "./form-widths";
import { localizeText } from "./localize";
import { pluginViewService } from "./plugin-view-host";
import type { OpenPluginDialogView } from "./plugin-view-service";

/**
 * Renders the plugin `dialog-view` trusted views that are currently open
 * through `ui.openView`. Each dialog is a host-owned Radix modal: the plugin
 * supplies only the body component, the host owns title, chrome, dismissal
 * and the `data-amll-plugin-scope` marker (theme scoping anchor, goal.md
 * "插件间关系" §2). These trusted components run with application privileges;
 * the scope marker is not a UI sandbox.
 */
export const PluginDialogViewHost = ({
	open,
}: {
	open: OpenPluginDialogView[];
}) => {
	const { i18n } = useTranslation();
	return (
		<>
			{open.map(({ id, pluginId, record }) => {
				const View = record.view as ComponentType;
				return (
					<Dialog.Root
						key={id}
						open
						onOpenChange={(next) => {
							if (!next) pluginViewService.close(id);
						}}
					>
						<Dialog.Content
							data-amll-modal-size={
								record.size === "full" ? "large" : (record.size ?? "medium")
							}
							maxWidth={
								record.size === "full"
									? "100%"
									: record.size && formWidths[record.size]
							}
						>
							<Dialog.Title>
								{localizeText(record.title, i18n.language)}
							</Dialog.Title>
							<div data-amll-plugin-scope={pluginId}>
								<View />
							</div>
						</Dialog.Content>
					</Dialog.Root>
				);
			})}
		</>
	);
};
