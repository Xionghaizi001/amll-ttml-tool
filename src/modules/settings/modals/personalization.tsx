import {
	DarkTheme24Regular,
	SlideTransition24Regular,
	ZoomIn24Regular,
} from "@fluentui/react-icons";
import { Flex, SegmentedControl, Select } from "@radix-ui/themes";
import { AnimatePresence, motion } from "framer-motion";
import { useAtom } from "jotai";
import { useTranslation } from "react-i18next";
import {
	type AnimationLevel,
	animationLevelAtom,
	DarkMode,
	darkModeAtom,
	uiZoomAtom,
	uiZoomLevels,
} from "$/states/main";
import { SettingsGroup, SettingsRow } from "./SettingsGroup";
import {
	SettingsSpectrogramCustomPalettePage,
	SettingsSpectrogramPalettePage,
} from "./spectrogram";
import { SettingsThemeSection } from "./theme";

const contentTransition = {
	duration: 0.25,
	ease: [0.4, 0, 0.2, 1],
} as const;

const contentVariants = {
	initial: { opacity: 0, y: 12 },
	animate: { opacity: 1, y: 0 },
} as const;

export const SettingsPersonalizationTab = ({
	subpage,
	onSubpageChange,
}: {
	subpage: "customPalette" | null;
	onSubpageChange: (subpage: "customPalette" | null) => void;
}) => {
	const [darkMode, setDarkMode] = useAtom(darkModeAtom);
	const [zoom, setZoom] = useAtom(uiZoomAtom);
	const [animationLevel, setAnimationLevel] = useAtom(animationLevelAtom);
	const { t } = useTranslation();
	const zoomTitle = t("settings.personalization.zoom", "缩放");
	const animationTitle = t("settings.personalization.animation", "动画效果");
	const spectrogramTitle = t("settingsDialog.tab.spectrogram", "频谱图");

	const subpageContent =
		subpage === "customPalette" ? (
			<SettingsSpectrogramCustomPalettePage />
		) : null;

	return (
		<AnimatePresence initial={false}>
			{subpage ? (
				<motion.div
					key={subpage}
					variants={contentVariants}
					initial="initial"
					animate="animate"
					exit="exit"
					transition={contentTransition}
				>
					{subpageContent}
				</motion.div>
			) : (
				<motion.div
					key="personalization-main"
					variants={contentVariants}
					initial="initial"
					animate="animate"
					transition={contentTransition}
				>
					<Flex direction="column" gap="4">
						<SettingsGroup>
							<SettingsRow
								icon={<DarkTheme24Regular />}
								title={t("settings.personalization.theme", "外观主题")}
								description={t(
									"settings.personalization.themeDesc",
									"选择界面使用浅色、深色，或跟随系统设置。",
								)}
								action={
									<SegmentedControl.Root
										value={darkMode}
										onValueChange={(value) => setDarkMode(value as DarkMode)}
									>
										<SegmentedControl.Item value={DarkMode.Light}>
											{t("settings.personalization.themeLight", "浅色")}
										</SegmentedControl.Item>
										<SegmentedControl.Item value={DarkMode.Dark}>
											{t("settings.personalization.themeDark", "深色")}
										</SegmentedControl.Item>
										<SegmentedControl.Item value={DarkMode.Auto}>
											{t("settings.personalization.themeAuto", "自动")}
										</SegmentedControl.Item>
									</SegmentedControl.Root>
								}
							/>
							<SettingsRow
								icon={<ZoomIn24Regular />}
								title={zoomTitle}
								action={
									<Select.Root
										value={String(zoom)}
										onValueChange={(value) => setZoom(Number(value))}
									>
										<Select.Trigger aria-label={zoomTitle} />
										<Select.Content>
											{uiZoomLevels.map((level) => (
												<Select.Item key={level} value={String(level)}>
													{level}%
												</Select.Item>
											))}
										</Select.Content>
									</Select.Root>
								}
							/>
							<SettingsRow
								icon={<SlideTransition24Regular />}
								title={animationTitle}
								description={t(
									"settings.personalization.animationDesc",
									"全部：开启所有动画；部分：关闭上下文菜单、下拉菜单、通知浮窗和 Ribbon Bar 切换动画；关闭：关闭所有动画。",
								)}
								action={
									<SegmentedControl.Root
										aria-label={animationTitle}
										value={animationLevel}
										onValueChange={(value) =>
											setAnimationLevel(value as AnimationLevel)
										}
									>
										<SegmentedControl.Item value="all">
											{t("settings.personalization.animationAll", "全部")}
										</SegmentedControl.Item>
										<SegmentedControl.Item value="partial">
											{t("settings.personalization.animationPartial", "部分")}
										</SegmentedControl.Item>
										<SegmentedControl.Item value="off">
											{t("settings.personalization.animationOff", "关闭")}
										</SegmentedControl.Item>
									</SegmentedControl.Root>
								}
							/>
						</SettingsGroup>

						<SettingsThemeSection />

						<SettingsGroup title={spectrogramTitle}>
							<SettingsSpectrogramPalettePage
								onOpenCustomPalette={() => onSubpageChange("customPalette")}
							/>
						</SettingsGroup>
					</Flex>
				</motion.div>
			)}
		</AnimatePresence>
	);
};
