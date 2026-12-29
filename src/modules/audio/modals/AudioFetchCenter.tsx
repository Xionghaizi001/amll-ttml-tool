import {
	ArrowUploadRegular,
	Folder24Regular,
	MusicNote2Filled,
	OpenRegular,
} from "@fluentui/react-icons";
import {
	Button,
	Dialog,
	DropdownMenu,
	Flex,
	Select,
	Text,
	TextField,
} from "@radix-ui/themes";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { Accordion } from "radix-ui";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CommandMenuItem } from "$/components/TopMenu/CommandMenuItem";
import { useLocalCommand } from "$/components/TopMenu/useLocalCommand";
import {
	type LibraryFolder,
	openLibrary,
} from "$/modules/settings/adapters/local-library";
import { AudioRouteEditor } from "$/modules/settings/modals/AudioRouteEditor";
import { lyricFileFlow } from "$/plugins/adapters/lyric-file-flow-host";
import { toast } from "$/plugins/adapters/notifications";
import {
	type AudioFetchProgress,
	type FetchedAudio,
	fetchAudio,
	finishAudioAcquisition,
	toAudioFile,
} from "$/plugins/trusted/audio-acquisition";
import {
	defaultAudioRouteAtom,
	planAudioRoute,
	processProviderAudioAtom,
} from "$/plugins/trusted/audio-processors";
import {
	audioProviderPreferencesAtom,
	audioProvidersAtom,
} from "$/plugins/trusted/audio-providers";
import { audioFetchDialogAtom } from "$/states/dialogs";
import { lyricLinesAtom } from "$/states/main";
import styles from "./AudioFetchCenter.module.css";
import {
	AppleMusicIcon,
	NeteaseIcon,
	QQMusicIcon,
	SpotifyIcon,
} from "./AudioPlatformIcons";

const sourcePlatforms = [
	{
		key: "ncmMusicId",
		label: "网易云音乐",
		Icon: NeteaseIcon,
		needles: ["netease", "ncm", "163"],
	},
	{
		key: "qqMusicId",
		label: "QQ 音乐",
		Icon: QQMusicIcon,
		needles: ["qqmusic", "qq-music", "tencent"],
	},
	{
		key: "spotifyId",
		label: "Spotify",
		Icon: SpotifyIcon,
		needles: ["spotify"],
	},
	{
		key: "appleMusicId",
		label: "Apple Music",
		Icon: AppleMusicIcon,
		needles: ["applemusic", "apple-music"],
	},
] as const;

function platformIdsFor(
	key: string,
	providers: Array<{ provider: { supports: { platformIds?: string[] } } }>,
) {
	const platform = sourcePlatforms.find((item) => item.key === key);
	if (!platform) return [];
	return [
		...new Set(
			providers
				.flatMap(({ provider }) => provider.supports.platformIds ?? [])
				.filter((id) => {
					const normalized = id.toLowerCase().replace(/[^a-z0-9]/g, "");
					return platform.needles.some((needle) =>
						normalized.includes(needle.replace(/[^a-z0-9]/g, "")),
					);
				}),
		),
	];
}

function normalizeTitle(value: string) {
	return value.toLocaleLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

function titleMatchScore(query: string, title: string) {
	const normalizedQuery = normalizeTitle(query);
	const normalizedTitle = normalizeTitle(title);
	if (!normalizedQuery || !normalizedTitle) return 0;
	if (normalizedTitle === normalizedQuery) return 3;
	if (normalizedTitle.includes(normalizedQuery)) return 2;
	if (normalizedQuery.includes(normalizedTitle)) return 1;
	const previous = Array.from(
		{ length: normalizedTitle.length + 1 },
		(_, i) => i,
	);
	for (let row = 1; row <= normalizedQuery.length; row++) {
		let diagonal = previous[0];
		previous[0] = row;
		for (let column = 1; column <= normalizedTitle.length; column++) {
			const above = previous[column];
			previous[column] = Math.min(
				previous[column] + 1,
				previous[column - 1] + 1,
				diagonal +
					(normalizedQuery[row - 1] === normalizedTitle[column - 1] ? 0 : 1),
			);
			diagonal = above;
		}
	}
	if (
		previous[normalizedTitle.length] <=
		Math.max(1, Math.floor(normalizedQuery.length * 0.25))
	)
		return 0.5;
	return 0;
}

function formatDownloadSpeed(bytesPerSecond: number) {
	if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`;
	if (bytesPerSecond < 1024 * 1024)
		return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
	return `${(bytesPerSecond / (1024 * 1024)).toFixed(2)} MB/s`;
}

export function AudioFetchCenter() {
	const [dialog, setDialog] = useAtom(audioFetchDialogAtom);
	const [fetchProgress, setFetchProgress] = useState<AudioFetchProgress | null>(
		null,
	);
	useEffect(() => {
		if (!dialog) setFetchProgress(null);
	}, [dialog]);
	return (
		<Dialog.Root open={!!dialog} onOpenChange={setDialog}>
			<Dialog.Content
				className={styles.dialogContent}
				maxWidth="1000px"
				onInteractOutside={(event) => event.preventDefault()}
			>
				{dialog && (
					<AudioFetchPanel
						initialFile={dialog === true ? undefined : dialog}
						onFetchProgress={setFetchProgress}
					/>
				)}
				{fetchProgress && (
					<div className={styles.progressContainer} aria-live="polite">
						{fetchProgress.bytesPerSecond !== undefined && (
							<span className={styles.speedLabel}>
								{formatDownloadSpeed(fetchProgress.bytesPerSecond)}
							</span>
						)}
						<div
							className={styles.progressTrack}
							role="progressbar"
							aria-valuemin={0}
							aria-valuemax={
								fetchProgress.totalBytes && fetchProgress.totalBytes > 0
									? fetchProgress.totalBytes
									: undefined
							}
							aria-valuenow={
								fetchProgress.totalBytes && fetchProgress.totalBytes > 0
									? fetchProgress.receivedBytes
									: undefined
							}
						>
							{fetchProgress.totalBytes && fetchProgress.totalBytes > 0 ? (
								<div
									className={styles.progressBar}
									style={{
										width: `${Math.min(100, (fetchProgress.receivedBytes / fetchProgress.totalBytes) * 100)}%`,
									}}
								/>
							) : (
								<div className={styles.progressBarIndeterminate} />
							)}
						</div>
					</div>
				)}
			</Dialog.Content>
		</Dialog.Root>
	);
}

function AudioFetchPanel({
	initialFile,
	onFetchProgress,
}: {
	initialFile?: File;
	onFetchProgress: (progress: AudioFetchProgress | null) => void;
}) {
	const suggestionCommandId = `core.audioFetch.${useId()}.suggestion`;
	const [route, setRoute] = useState(useAtomValue(defaultAudioRouteAtom));
	const [includeProviders, setIncludeProviders] = useState(
		useAtomValue(processProviderAudioAtom),
	);
	const providers = useAtomValue(audioProvidersAtom);
	const preferences = useAtomValue(audioProviderPreferencesAtom);
	const lyric = useAtomValue(lyricLinesAtom);
	const setDialog = useSetAtom(audioFetchDialogAtom);
	const operation = useRef<AbortController | null>(null);
	useEffect(() => () => operation.current?.abort(), []);
	const [pending, setPending] = useState<FetchedAudio | { file: File } | null>(
		initialFile ? { file: initialFile } : null,
	);
	const { t } = useTranslation();
	const inputRef = useRef<HTMLInputElement>(null);
	const [folders, setFolders] = useState<LibraryFolder[]>([]);
	const [libraryQuery, setLibraryQuery] = useState(
		lyric.metadata
			.find((item) => item.key === "musicName")
			?.value.find(Boolean) ?? "",
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [fileDragOver, setFileDragOver] = useState(false);
	const [platformInputs, setPlatformInputs] = useState<Record<string, string>>(
		{},
	);
	const [platformQualities, setPlatformQualities] = useState<
		Record<string, string>
	>({});
	const [suggestionsOpen, setSuggestionsOpen] = useState<string | null>(null);
	useLocalCommand(suggestionCommandId, (args) => {
		if (
			!args ||
			typeof args !== "object" ||
			!("platformKey" in args) ||
			!("value" in args) ||
			typeof args.platformKey !== "string" ||
			typeof args.value !== "string"
		)
			return;
		const { platformKey, value } = args;
		setPlatformInputs((all) => ({ ...all, [platformKey]: value }));
	});
	const libraryMatch = (() => {
		if (!libraryQuery.trim()) return null;
		const candidates = folders.flatMap((folder) =>
			(
				folder.tracks ??
				folder.paths.map((path) => ({
					path,
					fileName: path.split("/").at(-1) ?? path,
					title: (path.split("/").at(-1) ?? path).replace(/\.[^.]+$/, ""),
				}))
			).map((track) => ({
				folder,
				track,
				score: Math.max(
					titleMatchScore(libraryQuery, track.title),
					titleMatchScore(libraryQuery, track.fileName.replace(/\.[^.]+$/, "")),
				),
			})),
		);
		return (
			candidates
				.filter(({ score }) => score > 0)
				.sort((a, b) => b.score - a.score)[0] ?? null
		);
	})();

	useEffect(() => {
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
				if (active) setError(t("audioFetch.libraryError", "读取本地曲库失败"));
			});
		return () => {
			active = false;
		};
	}, [t]);

	const importAudio = async () => {
		if (!pending || busy) return;
		setBusy(true);
		setError("");
		const controller = new AbortController();
		operation.current = controller;
		const { signal } = controller;
		try {
			if ("providerId" in pending) {
				const result = await finishAudioAcquisition(
					pending,
					planAudioRoute(includeProviders ? route : []),
					signal,
					async (file) => {
						await lyricFileFlow.loadAudio(toAudioFile(file));
						return { ok: true, value: null };
					},
				);
				if (!result.ok) {
					setError(result.error.message);
					return;
				}
			} else {
				await lyricFileFlow.loadOpenedAudio(pending.file, route, signal);
			}
			if (!signal.aborted) setDialog(false);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const selectFile = (file?: File) => {
		if (!file || busy) return;
		setError("");
		setPending({ file });
	};

	const loadFetched = async (
		providerId: string,
		source:
			| { kind: "link"; url: string }
			| { kind: "platform-track"; platformId: string; trackId: string },
		quality?: string,
	) => {
		setBusy(true);
		setPending(null);
		setError("");
		const controller = new AbortController();
		operation.current = controller;
		onFetchProgress({
			receivedBytes: 0,
			totalBytes: undefined,
			bytesPerSecond: undefined,
		});
		try {
			const result = await fetchAudio(
				{
					signal: controller.signal,
					source,
					providerId,
					quality: quality as
						| import("@amll-ttml-tool/plugin-sdk-js").TrustedJsAudioQualityV0
						| undefined,
				},
				{
					onProgress: (progress) => {
						if (!controller.signal.aborted) onFetchProgress(progress);
					},
				},
			);
			if (!result.ok) {
				setError(result.error.message);
				toast.error(result.error.message);
				return;
			}
			setPending(result);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			onFetchProgress(null);
			setBusy(false);
		}
	};

	const loadLibraryFile = async (folder: LibraryFolder, path: string) => {
		setBusy(true);
		setPending(null);
		setError("");
		try {
			if (
				(await folder.handle.requestPermission({ mode: "read" })) !== "granted"
			)
				throw new Error(t("audioFetch.permission", "没有本地曲库读取权限"));
			let dir = folder.handle;
			const parts = path.split("/");
			for (const part of parts.slice(0, -1))
				dir = await dir.getDirectoryHandle(part);
			const name = parts.at(-1);
			if (!name)
				throw new Error(t("audioFetch.invalidPath", "曲库文件路径无效"));
			const handle = await dir.getFileHandle(name);
			setPending({ file: await handle.getFile() });
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className={styles.panel}>
			<Flex className={styles.header} align="center" gap="3">
				<Dialog.Title mb="0" style={{ flexShrink: 0 }}>
					{t("audioFetch.title", "获取音频")}
				</Dialog.Title>
				<Text
					role="status"
					truncate
					size="2"
					color="gray"
					align="right"
					className={styles.fileName}
					title={pending?.file.name}
				>
					{pending?.file.name}
				</Text>
				<Dialog.Close>
					<Button variant="soft" color="gray">
						{t("confirmDialog.cancel", "取消")}
					</Button>
				</Dialog.Close>
				<Button
					disabled={!pending || busy}
					loading={busy && !!pending}
					onClick={importAudio}
				>
					{t("audioFetch.import", "导入音频")}
				</Button>
			</Flex>
			<div className={styles.sources}>
				<Dialog.Description size="2" mb="2">
					{t("audioFetch.description", "选择音频来源")}
				</Dialog.Description>
				<Accordion.Root type="single" collapsible className={styles.cardGroup}>
					<Accordion.Item className={styles.card} value="file">
						<Accordion.Header className={styles.cardHeader}>
							<Accordion.Trigger className={styles.cardTitle}>
								<Flex gap="3" align="center">
									<OpenRegular className={styles.sourceIcon} />
									{t("audioFetch.openFile", "打开文件")}
								</Flex>
							</Accordion.Trigger>
						</Accordion.Header>
						<Accordion.Content className={styles.cardContent}>
							<div
								className={styles.fileDropZone}
								data-drag-over={fileDragOver}
								onDragOver={(event) => {
									event.preventDefault();
									setFileDragOver(true);
								}}
								onDragLeave={(event) => {
									if (
										!event.currentTarget.contains(
											event.relatedTarget as Node | null,
										)
									)
										setFileDragOver(false);
								}}
								onDrop={(event) => {
									event.preventDefault();
									setFileDragOver(false);
									selectFile(event.dataTransfer.files[0]);
								}}
							>
								<input
									ref={inputRef}
									hidden
									type="file"
									accept="audio/*"
									disabled={busy}
									onChange={(e) => {
										selectFile(e.target.files?.[0]);
										e.currentTarget.value = "";
									}}
								/>
								<button
									type="button"
									className={styles.fileDropButton}
									disabled={busy}
									onClick={() => inputRef.current?.click()}
								>
									<ArrowUploadRegular className={styles.fileDropIcon} />
									<span>
										{t("audioFetch.dropPrompt", "点击选择文件")}
										<br />
										{t("audioFetch.dropHint", "或拖放到此处以加载")}
									</span>
								</button>
							</div>
						</Accordion.Content>
					</Accordion.Item>
					<Accordion.Item className={styles.card} value="library">
						<Accordion.Header className={styles.cardHeader}>
							<Accordion.Trigger className={styles.cardTitle}>
								<Flex gap="3" align="center">
									<Folder24Regular className={styles.sourceIcon} />
									{t("audioFetch.library", "本地曲库")}
								</Flex>
							</Accordion.Trigger>
						</Accordion.Header>
						<Accordion.Content className={styles.cardContent}>
							<Flex direction="column" gap="2" mt="3">
								{folders.length ? (
									<div className={styles.sourceInputRow}>
										<TextField.Root
											placeholder={t(
												"audioFetch.searchLibrary",
												"搜索本地曲库…",
											)}
											value={libraryQuery}
											onChange={(event) => setLibraryQuery(event.target.value)}
										/>
										{libraryMatch && (
											<Button
												size="1"
												variant="soft"
												disabled={busy}
												onClick={() =>
													loadLibraryFile(
														libraryMatch.folder,
														libraryMatch.track.path,
													)
												}
											>
												{libraryMatch.track.title}
											</Button>
										)}
									</div>
								) : (
									<Text size="2" color="gray">
										{t(
											"audioFetch.noLibrary",
											"尚未添加曲库文件夹，请在音频设置中添加。",
										)}
									</Text>
								)}
							</Flex>
						</Accordion.Content>
					</Accordion.Item>
					{sourcePlatforms.map((platform) => {
						const ids = platformIdsFor(platform.key, providers);
						const suggestions = lyric.metadata
							.filter((item) =>
								item.key.toLowerCase().includes(platform.key.toLowerCase()),
							)
							.flatMap((item) => item.value)
							.filter(Boolean);
						const matching = providers.filter(
							({ provider, enabled }) =>
								enabled &&
								(provider.supports.platformIds ?? []).some((id) =>
									ids.includes(id),
								),
						);
						const input = platformInputs[platform.key] ?? suggestions[0] ?? "";
						return (
							<Accordion.Item
								className={`${styles.card} ${matching.length ? "" : styles.cardWithoutProvider}`}
								value={platform.key}
								key={platform.key}
								disabled={matching.length === 0}
							>
								<Accordion.Header className={styles.cardHeader}>
									<Accordion.Trigger className={styles.cardTitle}>
										<platform.Icon className={styles.sourceIcon} />
										{platform.label}
										{matching.length === 0 && (
											<Text className={styles.cardStatus} size="2" color="gray">
												{t("audioFetch.noProviderForPlatform", "没有提供者")}
											</Text>
										)}
									</Accordion.Trigger>
								</Accordion.Header>
								<Accordion.Content className={styles.cardContent}>
									{matching.length ? (
										<>
											<div className={styles.sourceInputRow}>
												<TextField.Root
													placeholder={t(
														"audioFetch.idOrLink",
														"请输入 ID 或链接…",
													)}
													value={input}
													onChange={(event) =>
														setPlatformInputs((all) => ({
															...all,
															[platform.key]: event.target.value,
														}))
													}
												>
													{suggestions.length > 0 && (
														<TextField.Slot side="right" pr="1">
															<div className={styles.suggestionActions}>
																<button
																	type="button"
																	className={styles.suggestionChip}
																	onClick={() =>
																		setPlatformInputs((all) => ({
																			...all,
																			[platform.key]: suggestions[0],
																		}))
																	}
																>
																	{suggestions[0]}
																</button>
																{suggestions.length > 1 && (
																	<DropdownMenu.Root
																		open={suggestionsOpen === platform.key}
																		onOpenChange={(value) =>
																			setSuggestionsOpen(
																				value ? platform.key : null,
																			)
																		}
																	>
																		<DropdownMenu.Trigger>
																			<Button size="1" variant="soft">
																				...
																			</Button>
																		</DropdownMenu.Trigger>
																		<DropdownMenu.Content>
																			{[...new Set(suggestions)].map(
																				(value) => (
																					<CommandMenuItem
																						key={value}
																						commandId={suggestionCommandId}
																						args={{
																							platformKey: platform.key,
																							value,
																						}}
																					>
																						{value}
																					</CommandMenuItem>
																				),
																			)}
																		</DropdownMenu.Content>
																	</DropdownMenu.Root>
																)}
															</div>
														</TextField.Slot>
													)}
												</TextField.Root>
											</div>
											{matching.map(({ id, provider, icon }) => {
												const quality =
													platformQualities[`${platform.key}:${id}`];
												const effectiveQuality =
													quality ??
													(provider.supports.quality.includes(
														preferences.quality as never,
													)
														? preferences.quality
														: undefined);
												const platformId = provider.supports.platformIds?.find(
													(supportedId) => ids.includes(supportedId),
												);
												return (
													<div className={styles.providerRow} key={id}>
														<div className={styles.providerName}>
															{icon ? (
																<img
																	className={styles.providerIcon}
																	src={
																		icon.startsWith("data:")
																			? icon
																			: `data:image/png;base64,${icon}`
																	}
																	alt=""
																/>
															) : (
																<MusicNote2Filled
																	className={styles.providerIconFallback}
																/>
															)}
															<Text>{provider.name}</Text>
														</div>
														<Select.Root
															value={effectiveQuality ?? ""}
															onValueChange={(value) =>
																setPlatformQualities((all) => ({
																	...all,
																	[`${platform.key}:${id}`]: value,
																}))
															}
														>
															<Select.Trigger
																className={styles.qualitySelect}
																placeholder={t(
																	"audioFetch.globalQuality",
																	"跟随全局音质",
																)}
															/>
															<Select.Content>
																{provider.supports.quality.map((item) => (
																	<Select.Item key={item} value={item}>
																		{item}
																	</Select.Item>
																))}
															</Select.Content>
														</Select.Root>
														<Button
															size="1"
															variant="soft"
															disabled={busy || !input.trim()}
															onClick={() => {
																const source = /^https:\/\//i.test(input.trim())
																	? { kind: "link" as const, url: input.trim() }
																	: {
																			kind: "platform-track" as const,
																			platformId: platformId ?? "",
																			trackId: input.trim(),
																		};
																void loadFetched(id, source, quality);
															}}
														>
															{t("audioFetch.fetch", "获取音频")}
														</Button>
													</div>
												);
											})}
										</>
									) : (
										<Text size="2" color="gray">
											{t("audioFetch.noProviderForPlatform", "没有提供者")}
										</Text>
									)}
								</Accordion.Content>
							</Accordion.Item>
						);
					})}
				</Accordion.Root>
				{error && (
					<Text role="alert" color="red" size="2" mt="3">
						{error}
					</Text>
				)}
				{busy && !pending && (
					<Text role="status" size="2" mt="2">
						{t("audioFetch.loading", "正在获取音频…")}
					</Text>
				)}
			</div>
			<aside className={styles.options}>
				<AudioRouteEditor
					title={
						<Text size="2" weight="regular">
							{t("audioFetch.importOptions", "导入选项")}
						</Text>
					}
					route={route}
					setRoute={setRoute}
					includeProviders={includeProviders}
					setIncludeProviders={setIncludeProviders}
				/>
				<Text as="p" color="gray" size="2" mt="2">
					{t("audioFetch.once", "仅对本次导入生效")}
				</Text>
			</aside>
		</div>
	);
}
