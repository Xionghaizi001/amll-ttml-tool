import { atom } from "jotai";
import type { JsError } from "$/modules/ttml-processor/types";

export const settingsDialogAtom = atom(false);
export const settingsTabAtom = atom("common");
export const latencyTestDialogAtom = atom(false);
/** 拖入音频时携带待确认的文件，关闭弹窗时一并清除。 */
export const audioFetchDialogAtom = atom<boolean | File>(false);
export const pluginStoreDialogAtom = atom(false);
/** Plugin manager page: a host section or a plugin `settings-view` id. */
export const pluginStoreSectionAtom = atom("available");
export const pluginStoreDependencyAtom = atom<string | null>(null);
export const confirmDialogAtom = atom<{
	open: boolean;
	title: string;
	description: string;
	onConfirm?: () => void;
	onCancel?: () => void;
}>({
	open: false,
	title: "",
	description: "",
});
export const historyRestoreDialogAtom = atom(false);
export const ttmlErrorDialogAtom = atom<{
	error: JsError;
	rawText?: string;
} | null>(null);
