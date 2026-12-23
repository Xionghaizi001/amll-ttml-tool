import {
	Add20Regular,
	FolderOpen20Regular,
	MusicNote220Regular,
	Navigation20Regular,
	Options20Regular,
} from "@fluentui/react-icons";
import { DropdownMenu, Flex, IconButton, Select, Text } from "@radix-ui/themes";
import { useAtomValue } from "jotai";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { CommandMenuItem } from "$/components/TopMenu/CommandMenuItem";
import { useLocalCommand } from "$/components/TopMenu/useLocalCommand";
import { audioProcessorsAtom } from "$/plugins/trusted/audio-processors";
import styles from "./SettingsDialog.module.css";
import { SettingsGroup } from "./SettingsGroup";

export function AudioRouteEditor({
	title,
	route,
	setRoute,
	includeProviders,
	setIncludeProviders,
}: {
	title: ReactNode;
	route: string[];
	setRoute: (route: string[]) => void;
	includeProviders: boolean;
	setIncludeProviders: (include: boolean) => void;
}) {
	const { t } = useTranslation();
	const processors = useAtomValue(audioProcessorsAtom);
	const commandPrefix = `core.audioRoute.${useId()}`;
	const [menu, setMenu] = useState<number | null>(null);
	const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
	function reordered(from: number, to: number) {
		const next = [...route];
		next.splice(to, 0, ...next.splice(from, 1));
		return next;
	}
	const items = drag ? reordered(drag.from, drag.to) : route;
	const addLabel = t("settings.audio.addProcessor", "添加处理器");
	const commandIds = {
		add: `${commandPrefix}.add`,
		moveUp: `${commandPrefix}.moveUp`,
		moveDown: `${commandPrefix}.moveDown`,
		remove: `${commandPrefix}.remove`,
	};
	useLocalCommand(commandIds.add, (args) => {
		if (typeof args === "string") setRoute([...route, args]);
	});
	useLocalCommand(commandIds.moveUp, (args) => {
		if (typeof args === "number" && args > 0)
			setRoute(reordered(args, args - 1));
	});
	useLocalCommand(commandIds.moveDown, (args) => {
		if (typeof args === "number" && args < route.length - 1)
			setRoute(reordered(args, args + 1));
	});
	useLocalCommand(commandIds.remove, (args) => {
		if (typeof args === "number") setRoute(route.filter((_, i) => i !== args));
	});
	return (
		<SettingsGroup
			title={
				<Flex as="span" align="center" justify="between">
					{title}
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
								<CommandMenuItem key={id} commandId={commandIds.add} args={id}>
									{processor.name}
								</CommandMenuItem>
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
								? FolderOpen20Regular
								: MusicNote220Regular;
					const name =
						id === null
							? t("settings.audio.loadAudio", "加载音频")
							: (entry?.processor.name ?? id);
					return (
						<li
							// biome-ignore lint/suspicious/noArrayIndexKey: 拖动预览时固定每个位置的 DOM，保留手柄的指针捕获。
							key={index}
							className={styles.audioStep}
							data-active={drag?.to === position || undefined}
						>
							<Text color="gray" align="center" style={{ minWidth: 20 }}>
								{index + 1}
							</Text>
							<StepIcon aria-hidden className={styles.settingsRowIcon} />
							{index === 0 ? (
								<Flex style={{ flex: 1, minWidth: 0 }}>
									<Select.Root
										value={includeProviders ? "all" : "local"}
										onValueChange={(value) =>
											setIncludeProviders(value === "all")
										}
									>
										<Select.Trigger
											aria-label={t(
												"settings.audio.processingScope",
												"音频处理范围",
											)}
											style={{ maxWidth: "100%" }}
										/>
										<Select.Content>
											<Select.Item value="all">
												{t(
													"settings.audio.openFileOrProvider",
													"打开文件或从提供者获取文件",
												)}
											</Select.Item>
											<Select.Item value="local">
												{t("settings.audio.openFile", "打开文件")}
											</Select.Item>
										</Select.Content>
									</Select.Root>
								</Flex>
							) : (
								<Text truncate style={{ flex: 1 }}>
									{name}
								</Text>
							)}
							{id !== null && !entry && (
								<Text color="amber" size="1">
									{t("settings.audio.processorUnavailable", "处理器不可用")}
								</Text>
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
										<CommandMenuItem
											commandId={commandIds.moveUp}
											args={position}
											disabled={position === 0}
										>
											{t("settings.audio.moveUp", "上移")}
										</CommandMenuItem>
										<CommandMenuItem
											commandId={commandIds.moveDown}
											args={position}
											disabled={position === route.length - 1}
										>
											{t("settings.audio.moveDown", "下移")}
										</CommandMenuItem>
										<CommandMenuItem
											color="red"
											commandId={commandIds.remove}
											args={position}
										>
											{t("settings.audio.removeProcessor", "移除")}
										</CommandMenuItem>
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
