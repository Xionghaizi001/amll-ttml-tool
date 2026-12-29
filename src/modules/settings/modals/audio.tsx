import {
	MusicNote224Regular,
	Speaker224Regular,
	TopSpeed24Regular,
	Folder24Regular,
	ChevronRight20Regular,
	ArrowUp16Regular,
	ArrowDown16Regular,
	ArrowSort24Regular,
	Star24Regular,
	MusicNote124Regular,
	Dismiss24Regular,
	ArrowReset24Regular,
} from "@fluentui/react-icons";
import {
	Flex,
	Select,
	Slider,
	Text,
	Button,
	Switch,
	IconButton,
} from "@radix-ui/themes";
import { AudioRouteEditor } from "./AudioRouteEditor";
import { useAtom, useAtomValue } from "jotai";
import { useTranslation } from "react-i18next";
import { flushSync } from "react-dom";
import { resolveAudioProviderOptions } from "@amll-ttml-tool/plugin-sdk-js";
import {
	defaultAudioRouteAtom,
	processProviderAudioAtom,
} from "$/plugins/trusted/audio-processors";
import {
	AUDIO_QUALITY_ORDER,
	audioProviderPreferencesAtom,
	audioProvidersAtom,
} from "$/plugins/trusted/audio-providers";
import { SettingsGroup, SettingsRow } from "./SettingsGroup";
import { audioEngine } from "$/modules/audio/audio-engine";
import {
	audioEngineStateAtom,
	loadedAudioAtom,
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
	const engineState = useAtomValue(audioEngineStateAtom);
	const audioFile = useAtomValue(loadedAudioAtom);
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
			<AudioPreferences />
			<DefaultRouteSettings />
			<SettingsGroup title={t("settings.audio.advanced", "高级选项")}>
				<SettingsRow icon={<Dismiss24Regular />}>
					<Button
						variant="ghost"
						color="gray"
						highContrast
						style={{ justifyContent: "start", minHeight: 44 }}
						disabled={!audioFile.size && engineState !== "loading"}
						onClick={() => audioEngine.closeMusic()}
					>
						{t("settings.audio.closeFile", "关闭当前音频文件")}
					</Button>
				</SettingsRow>
				<SettingsRow icon={<ArrowReset24Regular />}>
					<Button
						variant="ghost"
						color="gray"
						highContrast
						style={{ justifyContent: "start", minHeight: 44 }}
						onClick={() => {
							// Terminate worker effects before the same file can reload.
							flushSync(() => {
								void audioEngine.resetAudioServices();
							});
						}}
					>
						{t("settings.audio.resetServices", "重置音频服务")}
					</Button>
				</SettingsRow>
			</SettingsGroup>
		</Flex>
	);
}

function DefaultRouteSettings() {
	const { t } = useTranslation();
	const [includeProviders, setIncludeProviders] = useAtom(
		processProviderAudioAtom,
	);
	const [route, setRoute] = useAtom(defaultAudioRouteAtom);
	return (
		<AudioRouteEditor
			title={t("settings.audio.defaultSteps", "默认处理步骤")}
			route={route}
			setRoute={setRoute}
			includeProviders={includeProviders}
			setIncludeProviders={setIncludeProviders}
		/>
	);
}

const qualities = AUDIO_QUALITY_ORDER;

function AudioPreferences() {
	const { t } = useTranslation();
	const providers = useAtomValue(audioProvidersAtom);
	const [prefs, setPrefs] = useAtom(audioProviderPreferencesAtom);
	const defaultQuality = t("settings.audio.defaultQuality", "默认音质");
	const preferredProvider = t("settings.audio.preferredProvider", "首选提供者");
	const preferred = providers.find(({ id }) => id === prefs.preferred);
	const ordered = providers.filter(({ id }) => id !== prefs.preferred);

	function move(index: number, offset: number) {
		const ids = ordered.map(({ id }) => id);
		ids.splice(index + offset, 0, ...ids.splice(index, 1));
		setPrefs((prev) => {
			// Keep the positions of the pinned provider and unloaded plugins.
			let next = 0;
			const order = prev.order.map((id) =>
				ids.includes(id) ? ids[next++] : id,
			);
			return { ...prev, order: [...order, ...ids.slice(next)] };
		});
	}

	return (
		<SettingsGroup title={t("settings.audio.preferences", "偏好设置")}>
			<SettingsRow
				icon={<MusicNote124Regular />}
				title={defaultQuality}
				action={
					<Select.Root
						value={prefs.quality ?? "auto"}
						onValueChange={(value) =>
							setPrefs((prev) => ({
								...prev,
								quality: qualities.find((item) => item === value),
							}))
						}
					>
						<Select.Trigger aria-label={defaultQuality} />
						<Select.Content>
							<Select.Item value="auto">
								{t("settings.audio.providerDefault", "由提供者决定")}
							</Select.Item>
							{qualities.map((quality) => (
								<Select.Item key={quality} value={quality}>
									{quality}
								</Select.Item>
							))}
						</Select.Content>
					</Select.Root>
				}
			/>
			<SettingsRow
				icon={<Star24Regular />}
				title={preferredProvider}
				action={
					<Select.Root
						disabled={!providers.length}
						value={preferred ? `id:${preferred.id}` : "auto"}
						onValueChange={(value) =>
							setPrefs((prev) => ({
								...prev,
								preferred: providers.find(({ id }) => `id:${id}` === value)?.id,
							}))
						}
					>
						<Select.Trigger aria-label={preferredProvider} />
						<Select.Content>
							<Select.Item value="auto">
								{t("settings.audio.automatic", "自动")}
							</Select.Item>
							{providers.map(({ id, provider, enabled }) => (
								<Select.Item key={id} value={`id:${id}`} disabled={!enabled}>
									{provider.name}
								</Select.Item>
							))}
						</Select.Content>
					</Select.Root>
				}
			/>
			{ordered.length > 1 && (
				<SettingsRow icon={<ArrowSort24Regular />}>
					<Flex align="center" justify="between">
						{t("settings.audio.providerOrder", "提供者顺序")}
						<Button
							variant="ghost"
							disabled={!prefs.order.length}
							onClick={() => setPrefs((prev) => ({ ...prev, order: [] }))}
						>
							{t("settings.audio.resetOrder", "恢复默认顺序")}
						</Button>
					</Flex>
					{ordered.map(({ id, provider, enabled }, index) => (
						<Flex key={id} align="center" gap="2" mt="2">
							<Text
								truncate
								size="2"
								color={enabled ? undefined : "gray"}
								style={{ flex: 1 }}
							>
								{provider.name}
							</Text>
							<IconButton
								size="1"
								variant="soft"
								aria-label={`${t("settings.audio.moveUp", "上移")} ${provider.name}`}
								disabled={index === 0}
								onClick={() => move(index, -1)}
							>
								<ArrowUp16Regular />
							</IconButton>
							<IconButton
								size="1"
								variant="soft"
								aria-label={`${t("settings.audio.moveDown", "下移")} ${provider.name}`}
								disabled={index === ordered.length - 1}
								onClick={() => move(index, 1)}
							>
								<ArrowDown16Regular />
							</IconButton>
						</Flex>
					))}
				</SettingsRow>
			)}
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
