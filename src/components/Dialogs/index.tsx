import { useAtomValue } from "jotai";
import {
	lazy,
	type ReactNode,
	Suspense,
	useEffect,
	useState,
	useSyncExternalStore,
} from "react";
import { declarativeFormService } from "$/plugins/ui/declarative-form-service";
import { pluginViewService } from "$/plugins/ui/plugin-view-host";
import {
	audioFetchDialogAtom,
	confirmDialogAtom,
	historyRestoreDialogAtom,
	latencyTestDialogAtom,
	pluginStoreDialogAtom,
	settingsDialogAtom,
	ttmlErrorDialogAtom,
} from "$/states/dialogs";

const SettingsDialog = lazy(async () => ({
	default: (await import("$/modules/settings/modals")).SettingsDialog,
}));
const LatencyTestDialog = lazy(async () => ({
	default: (await import("$/modules/audio/modals/LatencyTest"))
		.LatencyTestDialog,
}));
const AudioFetchCenter = lazy(async () => ({
	default: (await import("$/modules/audio/modals/AudioFetchCenter"))
		.AudioFetchCenter,
}));
const ConfirmationDialog = lazy(async () => ({
	default: (await import("./confirmation")).ConfirmationDialog,
}));
const HistoryRestoreDialog = lazy(async () => ({
	default: (await import("$/modules/project/modals/HistoryRestore"))
		.HistoryRestoreDialog,
}));
const TtmlErrorDialog = lazy(async () => ({
	default: (await import("./TtmlErrorDialog")).TtmlErrorDialog,
}));
const DeclarativeFormHost = lazy(async () => ({
	default: (await import("$/plugins/ui/DeclarativeFormHost"))
		.DeclarativeFormHost,
}));
const PluginDialogViewHost = lazy(async () => ({
	default: (await import("$/plugins/ui/PluginDialogViewHost"))
		.PluginDialogViewHost,
}));

// Keep the controlled Radix root mounted after first use for exit animations and cleanup.
function OnFirstOpen({
	open,
	children,
}: {
	open: boolean;
	children: ReactNode;
}) {
	const [mounted, setMounted] = useState(open);
	useEffect(() => {
		if (open) setMounted(true);
	}, [open]);
	return open || mounted ? (
		<Suspense fallback={null}>{children}</Suspense>
	) : null;
}

export default function Dialogs() {
	const settings = useAtomValue(settingsDialogAtom);
	const manager = useAtomValue(pluginStoreDialogAtom);
	const latency = useAtomValue(latencyTestDialogAtom);
	const audio = !!useAtomValue(audioFetchDialogAtom);
	const confirm = useAtomValue(confirmDialogAtom).open;
	const history = useAtomValue(historyRestoreDialogAtom);
	const ttmlError = useAtomValue(ttmlErrorDialogAtom);
	const form = useSyncExternalStore(
		declarativeFormService.subscribe,
		declarativeFormService.getSnapshot,
		declarativeFormService.getSnapshot,
	);
	const views = useSyncExternalStore(
		pluginViewService.subscribe,
		pluginViewService.getSnapshot,
		pluginViewService.getSnapshot,
	);
	return (
		<>
			<OnFirstOpen open={settings || manager}>
				<SettingsDialog />
			</OnFirstOpen>
			<OnFirstOpen open={latency}>
				<LatencyTestDialog />
			</OnFirstOpen>
			<OnFirstOpen open={audio}>
				<AudioFetchCenter />
			</OnFirstOpen>
			<OnFirstOpen open={confirm}>
				<ConfirmationDialog />
			</OnFirstOpen>
			<OnFirstOpen open={history}>
				<HistoryRestoreDialog />
			</OnFirstOpen>
			<Suspense fallback={null}>
				{form && <DeclarativeFormHost key={form.id} request={form} />}
			</Suspense>
			<Suspense fallback={null}>
				{views.length > 0 && <PluginDialogViewHost open={views} />}
			</Suspense>
			<Suspense fallback={null}>{ttmlError && <TtmlErrorDialog />}</Suspense>
		</>
	);
}
