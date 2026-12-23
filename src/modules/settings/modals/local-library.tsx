import { Folder24Regular } from "@fluentui/react-icons";
import { Button, Flex, Text } from "@radix-ui/themes";
import { atom, useAtom } from "jotai";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import {
	type LibraryFolder,
	openLibrary,
	scanFolder,
} from "../adapters/local-library";
import { SettingsGroup, SettingsRow } from "./SettingsGroup";

const foldersAtom = atom<LibraryFolder[] | null>(null);
const busyAtom = atom(false);
const failedAtom = atom(false);

export function LocalLibrary() {
	const { t } = useTranslation();
	const [folders, setFolders] = useAtom(foldersAtom);
	const [busy, setBusy] = useAtom(busyAtom);
	const [failed, setFailed] = useAtom(failedAtom);
	const supported = typeof window.showDirectoryPicker === "function";

	useEffect(() => {
		if (!supported || folders) return;
		let active = true;
		openLibrary()
			.then(async (db) => {
				try {
					const rows = await db.getAll("folders");
					if (active) setFolders(rows);
				} finally {
					db.close();
				}
			})
			.catch(() => {
				if (active) setFailed(true);
			});
		return () => {
			active = false;
		};
	}, [supported, folders, setFolders, setFailed]);

	async function run(
		action: "add" | "scan" | "remove",
		folder?: LibraryFolder,
	) {
		setBusy(true);
		setFailed(false);
		try {
			let updated: LibraryFolder | undefined;
			if (action !== "remove") {
				const handle =
					folder?.handle ??
					(await window.showDirectoryPicker({ mode: "read" }));
				if (
					folder &&
					(await handle.requestPermission({ mode: "read" })) !== "granted"
				) {
					setFailed(true);
					return;
				}
				let id = folder?.id;
				if (!id) {
					for (const existing of folders ?? []) {
						if (await handle.isSameEntry(existing.handle)) {
							id = existing.id;
							break;
						}
					}
				}
				const indexed = await scanFolder(handle);
				updated = {
					id: id ?? crypto.randomUUID(),
					handle,
					...indexed,
				};
			}
			const db = await openLibrary();
			try {
				if (updated) await db.put("folders", updated);
				else if (folder) await db.delete("folders", folder.id);
				setFolders(await db.getAll("folders"));
			} finally {
				db.close();
			}
		} catch (error) {
			if (!(error instanceof DOMException && error.name === "AbortError"))
				setFailed(true);
		} finally {
			setBusy(false);
		}
	}

	if (!supported)
		return (
			<Text color="gray">
				{t(
					"settings.audio.unsupported",
					"当前浏览器不支持文件夹授权，请使用新版 Chrome 或 Edge。",
				)}
			</Text>
		);
	return (
		<Flex direction="column" gap="3" align="start">
			<Text size="2" color="gray">
				{t(
					"settings.audio.hint",
					"只读扫描所选文件夹及其子文件夹。移除文件夹不会删除本地文件。",
				)}
			</Text>
			<Button disabled={busy || !folders} onClick={() => run("add")}>
				{t("settings.audio.add", "添加文件夹")}
			</Button>
			{busy && (
				<Text role="status" size="2">
					{t("settings.audio.busy", "正在更新歌曲库…")}
				</Text>
			)}
			{failed && (
				<Text role="alert" size="2" color="red">
					{t(
						"settings.audio.error",
						"歌曲库更新失败，请检查文件夹读取权限和浏览器存储设置。",
					)}
				</Text>
			)}
			{folders && folders.length > 0 && (
				<Flex direction="column" width="100%">
					<SettingsGroup>
						{folders.map((folder) => (
							<SettingsRow
								key={folder.id}
								icon={<Folder24Regular />}
								title={folder.handle.name}
								description={t("settings.audio.count", "{total} 个音频文件", {
									total: folder.paths.length,
								})}
								action={
									<Flex gap="2" wrap="wrap">
										<Button
											variant="soft"
											disabled={busy}
											onClick={() => run("scan", folder)}
										>
											{t("settings.audio.scan", "重新扫描")}
										</Button>
										<Button
											variant="soft"
											color="red"
											disabled={busy}
											onClick={() => run("remove", folder)}
										>
											{t("settings.audio.remove", "移除")}
										</Button>
									</Flex>
								}
							/>
						))}
					</SettingsGroup>
				</Flex>
			)}
		</Flex>
	);
}
