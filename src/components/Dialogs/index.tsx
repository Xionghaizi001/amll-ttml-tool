import { LatencyTestDialog } from "$/modules/audio/modals/LatencyTest.tsx";
import { AudioFetchCenter } from "$/modules/audio/modals/AudioFetchCenter";
import { HistoryRestoreDialog } from "$/modules/project/modals/HistoryRestore.tsx";
import { SettingsDialog } from "$/modules/settings/modals/index.tsx";
import { DeclarativeFormHost } from "$/plugins/ui/DeclarativeFormHost";
import { PluginDialogViewHost } from "$/plugins/ui/PluginDialogViewHost";
import { ConfirmationDialog } from "./confirmation.tsx";
import { TtmlErrorDialog } from "./TtmlErrorDialog.tsx";

export const Dialogs = () => {
	return (
		<>
			<SettingsDialog />
			<LatencyTestDialog />
			<AudioFetchCenter />
			<ConfirmationDialog />
			<HistoryRestoreDialog />
			<DeclarativeFormHost />
			<PluginDialogViewHost />
			<TtmlErrorDialog />
		</>
	);
};

export default Dialogs;
