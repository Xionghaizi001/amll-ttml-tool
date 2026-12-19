import {
	MusicNote224Regular,
	Speaker224Regular,
	TopSpeed24Regular,
	Folder24Regular,
	ChevronRight20Regular,
} from "@fluentui/react-icons";
import { Flex, Select, Slider, Text, Button, Switch } from "@radix-ui/themes";
import { useAtom, useAtomValue } from "jotai";
import { useTranslation } from "react-i18next";
import { resolveAudioProviderOptions } from "@amll-ttml-tool/plugin-sdk-js";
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
		</Flex>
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
