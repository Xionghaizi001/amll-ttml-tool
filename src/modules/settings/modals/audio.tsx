import {
	Add20Regular,
	ArrowSwap20Regular,
	Globe20Regular,
	FolderOpen20Regular,
	MusicNote220Regular,
	Options20Regular,
	Navigation20Regular,
	MusicNote224Regular,
	Speaker224Regular,
	TopSpeed24Regular,
	Folder24Regular,
	ChevronRight20Regular,
} from "@fluentui/react-icons";
import {
	Flex,
	Select,
	Slider,
	Text,
	Button,
	DropdownMenu,
	IconButton,
	Switch,
} from "@radix-ui/themes";
import { useState } from "react";
import styles from "./SettingsDialog.module.css";
import { useAtom, useAtomValue } from "jotai";
import { useTranslation } from "react-i18next";
import { resolveAudioProviderOptions } from "@amll-ttml-tool/plugin-sdk-js";
import {
	audioProcessorsAtom,
	defaultAudioRouteAtom,
} from "$/plugins/trusted/audio-processors";
import {
	audioProviderPreferencesAtom,
	audioProvidersAtom,
} from "$/plugins/trusted/audio-providers";
import { SettingsGroup, SettingsRow } from "./SettingsGroup";
import {
	playbackRateAtom,
	stretchAlgorithmAtom,
	volumeAtom,
} from "$/modules/audio/states";
import type { StretchAlgorithm } from "$/modules/ffmpeg/types";

export function SettingsAudioTab({ openLibrary }: { openLibrary: () => void }) {
	const { t } = useTranslation();
	const [volume, setVolume] = useAtom(volumeAtom);
	const [playbackRate, setPlaybackRate] = useAtom(playbackRateAtom);
	const [stretchAlgorithm, setStretchAlgorithm] = useAtom(stretchAlgorithmAtom);
	return (
		<Flex direction="column" gap="4">
			<SettingsGroup title={t("settings.group.playback", "播放")}>
				<SettingsRow icon={<Speaker224Regular />}>
					<Flex direction="column" gap="2" align="start">
						<Flex
							align="center"
							justify="between"
							style={{ alignSelf: "stretch" }}
						>
							<Text>{t("settings.common.volume", "音乐音量")}</Text>
							<Text wrap="nowrap" color="gray" size="1">
								{(volume * 100).toFixed()}%
							</Text>
						</Flex>
						<Slider
							min={0}
							max={1}
							defaultValue={[volume]}
							step={0.01}
							onValueChange={(v) => setVolume(v[0])}
						/>
					</Flex>
				</SettingsRow>

				<SettingsRow icon={<TopSpeed24Regular />}>
					<Flex direction="column" gap="2" align="start">
						<Flex
							align="center"
							justify="between"
							style={{ alignSelf: "stretch" }}
						>
							<Text>{t("settings.common.playbackRate", "播放速度")}</Text>
							<Text wrap="nowrap" color="gray" size="1">
								{playbackRate.toFixed(2)}x
							</Text>
						</Flex>
						<Slider
							min={0.1}
							max={2}
							defaultValue={[playbackRate]}
							step={0.05}
							onValueChange={(v) => setPlaybackRate(v[0])}
						/>
					</Flex>
				</SettingsRow>

				<SettingsRow
					icon={<MusicNote224Regular />}
					title={t("settings.common.stretchAlgorithm", "音频变速算法")}
					description={
						stretchAlgorithm === "spectral"
							? t(
									"settings.common.stretchAlgorithmDesc.spectral",
									"Spectral（频域相位声码器）：保真度更高，但可能略微增加资源占用",
								)
							: t(
									"settings.common.stretchAlgorithmDesc.wsola",
									"WSOLA（时域波形相似叠加）：旧的变速算法。音质较差，但占用低",
								)
					}
					action={
						<Select.Root
							value={stretchAlgorithm}
							onValueChange={(v) => setStretchAlgorithm(v as StretchAlgorithm)}
						>
							<Select.Trigger />
							<Select.Content>
								<Select.Item value="spectral">
									{t(
										"settings.common.stretchAlgorithmOptions.spectral",
										"Spectral",
									)}
								</Select.Item>
								<Select.Item value="wsola">
									{t("settings.common.stretchAlgorithmOptions.wsola", "WSOLA")}
								</Select.Item>
							</Select.Content>
						</Select.Root>
					}
				/>
			</SettingsGroup>

			<SettingsGroup title={t("settings.audio.sources", "音频来源")}>
				<SettingsRow icon={<Folder24Regular />}>
					<Button
						variant="ghost"
						color="gray"
						highContrast
						style={{ justifyContent: "space-between", minHeight: 44 }}
						onClick={openLibrary}
					>
						{t("settings.audio.library", "本地歌曲库")}
						<ChevronRight20Regular aria-hidden />
					</Button>
				</SettingsRow>
				<ProviderSettings />
			</SettingsGroup>
			<DefaultRouteSettings />
		</Flex>
	);
}

function DefaultRouteSettings() {
	const { t } = useTranslation();
	const providers = useAtomValue(audioProvidersAtom);
	const [{ preferred }, setPrefs] = useAtom(audioProviderPreferencesAtom);
	const source = providers.find((item) => item.id === preferred);
	const openFile = t("settings.audio.openFile", "打开文件");
	const replaceLabel = t("settings.audio.replaceSource", "替换音频来源");
	const sourceIcon = preferred ? Globe20Regular : FolderOpen20Regular;
	const processors = useAtomValue(audioProcessorsAtom);
	const [route, setRoute] = useAtom(defaultAudioRouteAtom);
	const [menu, setMenu] = useState<number | null>(null);
	const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
	function reordered(from: number, to: number) {
		const next = [...route];
		next.splice(to, 0, ...next.splice(from, 1));
		return next;
	}
	const items = drag ? reordered(drag.from, drag.to) : route;
	const addLabel = t("settings.audio.addProcessor", "添加处理器");
	return (
		<SettingsGroup
			title={
				<Flex as="span" align="center" justify="between">
					{t("settings.audio.defaultSteps", "默认处理步骤")}
					<DropdownMenu.Root>
						<DropdownMenu.Trigger>
							<IconButton
								variant="ghost"
								color="gray"
								highContrast
								aria-label={addLabel}
								title={addLabel}
							>
								<Add20Regular />
							</IconButton>
						</DropdownMenu.Trigger>
						<DropdownMenu.Content>
							{!processors.length && (
								<DropdownMenu.Item disabled>
									{t("settings.audio.noProcessors", "暂无可用处理器")}
								</DropdownMenu.Item>
							)}
							{processors.map(({ id, processor }) => (
								<DropdownMenu.Item
									key={id}
									onSelect={() => setRoute([...route, id])}
								>
									{processor.name}
								</DropdownMenu.Item>
							))}
						</DropdownMenu.Content>
					</DropdownMenu.Root>
				</Flex>
			}
		>
			<ol className={styles.audioSteps}>
				{[null, ...items, null].map((id, index) => {
					const position = index - 1;
					const entry = processors.find((item) => item.id === id);
					const StepIcon =
						id !== null
							? Options20Regular
							: index === 0
								? sourceIcon
								: MusicNote220Regular;
					const name =
						id === null
							? index === 0
								? (source?.provider.name ?? preferred ?? openFile)
								: t("settings.audio.loadAudio", "加载音频")
							: (entry?.processor.name ?? id);
					return (
						<li
							key={index}
							className={styles.audioStep}
							data-active={drag?.to === position || undefined}
						>
							<Text color="gray" align="center" style={{ minWidth: 20 }}>
								{index + 1}
							</Text>
							<StepIcon aria-hidden className={styles.settingsRowIcon} />
							<Text truncate style={{ flex: 1 }}>
								{name}
							</Text>
							{id !== null && !entry && (
								<Text color="amber" size="1">
									{t("settings.audio.processorUnavailable", "处理器不可用")}
								</Text>
							)}
							{index === 0 && (
								<>
									{preferred && !source?.enabled && (
										<Text color="amber" size="1">
											{t("settings.audio.sourceUnavailable", "音频来源不可用")}
										</Text>
									)}
									<DropdownMenu.Root>
										<DropdownMenu.Trigger>
											<IconButton
												variant="ghost"
												color="gray"
												aria-label={replaceLabel}
												title={replaceLabel}
											>
												<ArrowSwap20Regular />
											</IconButton>
										</DropdownMenu.Trigger>
										<DropdownMenu.Content align="end">
											<DropdownMenu.RadioGroup
												value={preferred ?? ""}
												onValueChange={(value) =>
													setPrefs((prev) => ({
														...prev,
														preferred: value || undefined,
													}))
												}
											>
												<DropdownMenu.RadioItem value="">
													{openFile}
												</DropdownMenu.RadioItem>
												{providers.map(({ id, provider, enabled }) => (
													<DropdownMenu.RadioItem
														key={id}
														value={id}
														disabled={!enabled}
													>
														{provider.name}
													</DropdownMenu.RadioItem>
												))}
											</DropdownMenu.RadioGroup>
										</DropdownMenu.Content>
									</DropdownMenu.Root>
								</>
							)}
							{id === null ? (
								<Navigation20Regular
									aria-hidden
									style={{ color: "var(--gray-8)" }}
								/>
							) : (
								<DropdownMenu.Root
									open={menu === position}
									onOpenChange={(open) => setMenu(open ? position : null)}
								>
									<DropdownMenu.Trigger>
										<IconButton
											variant="ghost"
											color="gray"
											aria-label={name}
											className={styles.stepHandle}
											onPointerDown={(event) => {
												if (event.button !== 0 || !event.isPrimary) return;
												event.preventDefault();
												event.currentTarget.setPointerCapture(event.pointerId);
												setDrag({ from: position, to: position });
											}}
											onPointerMove={(event) => {
												if (
													!drag ||
													!event.currentTarget.hasPointerCapture(
														event.pointerId,
													)
												)
													return;
												const rows =
													event.currentTarget.closest("ol")?.children;
												if (!rows) return;
												const to = Array.from(rows)
													.slice(1, -1)
													.findIndex(
														(row) =>
															event.clientY <=
															row.getBoundingClientRect().bottom,
													);
												setDrag({
													...drag,
													to: to < 0 ? route.length - 1 : to,
												});
											}}
											onPointerUp={() => {
												if (!drag) return;
												setDrag(null);
												if (drag.from !== drag.to)
													setRoute(reordered(drag.from, drag.to));
												else setMenu(position);
											}}
											onLostPointerCapture={() => setDrag(null)}
										>
											<Navigation20Regular />
										</IconButton>
									</DropdownMenu.Trigger>
									<DropdownMenu.Content>
										<DropdownMenu.Item
											disabled={position === 0}
											onSelect={() =>
												setRoute(reordered(position, position - 1))
											}
										>
											{t("settings.audio.moveUp", "上移")}
										</DropdownMenu.Item>
										<DropdownMenu.Item
											disabled={position === route.length - 1}
											onSelect={() =>
												setRoute(reordered(position, position + 1))
											}
										>
											{t("settings.audio.moveDown", "下移")}
										</DropdownMenu.Item>
										<DropdownMenu.Item
											color="red"
											onSelect={() =>
												setRoute(route.filter((_, i) => i !== position))
											}
										>
											{t("settings.audio.removeProcessor", "移除")}
										</DropdownMenu.Item>
									</DropdownMenu.Content>
								</DropdownMenu.Root>
							)}
						</li>
					);
				})}
			</ol>
		</SettingsGroup>
	);
}

function ProviderSettings() {
	const providers = useAtomValue(audioProvidersAtom);
	const [prefs, setPrefs] = useAtom(audioProviderPreferencesAtom);
	return providers.map(({ id, provider, enabled }) => {
		const values = resolveAudioProviderOptions(
			provider,
			undefined,
			prefs.providerOptions?.[id],
		);
		function update(key: string, value: string | boolean) {
			setPrefs((prev) => ({
				...prev,
				providerOptions: {
					...prev.providerOptions,
					[id]: { ...prev.providerOptions?.[id], [key]: value },
				},
			}));
		}
		return (
			<SettingsRow key={id} icon={<MusicNote224Regular />}>
				<Flex align="center" justify="between" asChild>
					<label>
						{provider.name}
						<Switch
							checked={enabled}
							onCheckedChange={(checked) =>
								setPrefs((prev) => ({
									...prev,
									disabled: checked
										? prev.disabled.filter((item) => item !== id)
										: [...prev.disabled, id],
								}))
							}
						/>
					</label>
				</Flex>
				{enabled &&
					provider.options?.map((option) => (
						<Flex
							key={option.id}
							align="center"
							justify="between"
							mt="2"
							gap="2"
						>
							<Text size="2">{option.label}</Text>
							{option.type === "boolean" ? (
								<Switch
									aria-label={option.label}
									checked={values[option.id] === true}
									onCheckedChange={(value) => update(option.id, value)}
								/>
							) : (
								<Select.Root
									value={String(values[option.id])}
									onValueChange={(value) => update(option.id, value)}
								>
									<Select.Trigger aria-label={option.label} />
									<Select.Content>
										{option.choices.map((choice) => (
											<Select.Item key={choice.value} value={choice.value}>
												{choice.label}
											</Select.Item>
										))}
									</Select.Content>
								</Select.Root>
							)}
						</Flex>
					))}
			</SettingsRow>
		);
	});
}
