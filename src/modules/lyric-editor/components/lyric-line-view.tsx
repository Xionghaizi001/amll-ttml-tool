/*
 * Copyright 2023-2025 Steve Xiao (stevexmh@qq.com) and contributors.
 *
 * 本源代码文件是属于 AMLL TTML Tool 项目的一部分。
 * This source code file is a part of AMLL TTML Tool project.
 * 本项目的源代码的使用受到 GNU GENERAL PUBLIC LICENSE version 3 许可证的约束，具体可以参阅以下链接。
 * Use of this source code is governed by the GNU GPLv3 license that can be found through the following link.
 *
 * https://github.com/amll-dev/amll-ttml-tool/blob/main/LICENSE
 */

import { LineAdornments, WordAdornments } from "$/plugins/ui/LyricAdornments";
import {
	AddFilled,
	LinkMultiple20Regular,
	TextAlignRightFilled,
	VideoBackgroundEffectFilled,
} from "@fluentui/react-icons";
import {
	Button,
	ContextMenu,
	Flex,
	IconButton,
	Text,
	TextField,
} from "@radix-ui/themes";
import classNames from "classnames";
import { type Atom, atom, useAtomValue, useSetAtom, useStore } from "jotai";
import { splitAtom } from "jotai/utils";
import {
	type FC,
	Fragment,
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { LyricLineMenu } from "$/components/Menus/lyric-line-menu.tsx";
import {
	enableAutoRomanizationPredictionAtom,
	showLineRomanizationAtom,
	showLineTranslationAtom,
	showTimestampsAtom,
	showWordRomanizationInputAtom,
} from "$/modules/settings/states/index.ts";
import { visualizeTimestampUpdateAtom } from "$/modules/settings/states/sync.ts";
import { editorDocumentWriteAtom } from "$/plugins/adapters/editor-document";
import { toPluginWord } from "$/plugins/adapters/plugin-document";
import { useRomanizationPredictor } from "$/plugins/adapters/romanization";
import {
	animationLevelAtom,
	dragSourceAtom,
	isDraggingGlobalAtom,
	lyricLinesAtom,
	selectedLinesAtom,
	showEndTimeAsDurationAtom,
	ToolMode,
	toolModeAtom,
} from "$/states/main.ts";
import { type LyricLine, newLyricLine, newLyricWord } from "$/types/ttml.ts";
import { msToTimestamp } from "$/utils/timestamp.ts";
import styles from "./index.module.css";
import { LyricLineScroller, SubLineEdit } from "./lyric-line-interactions";
import { applyWordTextInput } from "$/plugins/adapters/word-text-input";
import LyricWordView from "./lyric-word-view.tsx";
import { RomanWordView } from "./roman-word-view.tsx";

// 定义一个派生 Atom，用于计算每一行的显示行号
const lineDisplayNumbersAtom = atom((get) => {
	const { lyricLines } = get(lyricLinesAtom);
	const displayNumbers: number[] = [];
	let currentNumber = 0;

	for (const [index, line] of lyricLines.entries()) {
		// 核心逻辑：只有当不是背景行时，计数器才+1
		// 这样背景行就会自动继承上一行的行号
		// 特例：首行从 1 开始
		if (!index || !line.isBG) {
			currentNumber++;
		}
		displayNumbers.push(currentNumber);
	}

	return displayNumbers;
});

export const LyricLineView: FC<{
	lineAtom: Atom<LyricLine>;
	lineIndex: number;
	onPointerDown: (e: React.PointerEvent, lineId: string, index: number) => void;
}> = memo(({ lineAtom, lineIndex, onPointerDown }) => {
	const { t } = useTranslation();
	const line = useAtomValue(lineAtom);
	const lineSelectedAtom = useMemo(() => {
		const a = atom((get) => get(selectedLinesAtom).has(line.id));
		if (import.meta.env.DEV) {
			a.debugLabel = `lineSelectedAtom-${line.id}`;
		}
		return a;
	}, [line.id]);
	const wordsAtom = useMemo(
		() => splitAtom(atom((get) => get(lineAtom).words)),
		[lineAtom],
	);
	const words = useAtomValue(wordsAtom);
	const lineSelected = useAtomValue(lineSelectedAtom);
	const editLyricLines = useSetAtom(editorDocumentWriteAtom);
	const lyricLines = useAtomValue(lyricLinesAtom);
	const animationLevel = useAtomValue(animationLevelAtom);
	const visualizeTimestampUpdate =
		useAtomValue(visualizeTimestampUpdateAtom) && animationLevel !== "off";
	const showTimestamps = useAtomValue(showTimestampsAtom);
	const showEndTimeAsDuration = useAtomValue(showEndTimeAsDurationAtom);
	const toolMode = useAtomValue(toolModeAtom);
	const isDragging = useAtomValue(isDraggingGlobalAtom);
	const dragSource = useAtomValue(dragSourceAtom);
	const store = useStore();
	const isDragged = isDragging && dragSource === "main" && lineSelected;
	const wordsContainerRef = useRef<HTMLDivElement>(null);

	// 创建一个仅订阅当前行显示行号的 atom，优化性能
	const displayNumberAtom = useMemo(
		() => atom((get) => get(lineDisplayNumbersAtom)[lineIndex]),
		[lineIndex],
	);
	const displayNumber = useAtomValue(displayNumberAtom);

	const hasError = useMemo(() => {
		if (line.startTime > line.endTime) {
			return true;
		}
		for (const word of line.words) {
			if (word.startTime > word.endTime) {
				return true;
			}
		}
		return false;
	}, [line.startTime, line.endTime, line.words]);

	const showWordRomanizationInput = useAtomValue(showWordRomanizationInputAtom);
	const showTranslation = useAtomValue(showLineTranslationAtom);
	const showRomanization = useAtomValue(showLineRomanizationAtom);
	const editingRomanWordIndexAtom = useMemo(
		() => atom<number | null>(null),
		[],
	);
	const editingRomanWordIndex = useAtomValue(editingRomanWordIndexAtom);
	const enablePrediction = useAtomValue(enableAutoRomanizationPredictionAtom);
	const predictRomanization = useRomanizationPredictor();

	const startTimeRef = useRef<HTMLDivElement>(null);
	const endTimeRef = useRef<HTMLButtonElement>(null);
	const [enableInsert, setEnableInsert] = useState(false);
	const [endTimeLinked, setEndTimeLinked] = useState(() =>
		Boolean(line.endTimeLink),
	);
	const originalEndTimeRef = useRef<number | null>(null);
	const originalNextStartTimeRef = useRef<number | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: 用于呈现时间戳更新效果
	useEffect(() => {
		if (!visualizeTimestampUpdate) return;
		const animation = startTimeRef.current?.animate(
			[
				{
					backgroundColor: "var(--green-a8)",
				},
				{
					backgroundColor: "var(--green-a4)",
				},
			],
			{
				duration: 500,
			},
		);

		return () => {
			animation?.cancel();
		};
	}, [line.startTime, visualizeTimestampUpdate]);

	useLayoutEffect(() => {
		if (toolMode !== ToolMode.Edit) {
			setEnableInsert(false);
		}
	}, [toolMode]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: 用于呈现时间戳更新效果
	useEffect(() => {
		if (!visualizeTimestampUpdate) return;
		const animation = endTimeRef.current?.animate(
			[
				{
					backgroundColor: "var(--red-a8)",
				},
				{
					backgroundColor: "var(--red-a4)",
				},
			],
			{
				duration: 500,
			},
		);

		return () => {
			animation?.cancel();
		};
	}, [line.endTime, visualizeTimestampUpdate]);

	useEffect(() => {
		if (!endTimeLinked) return;
		const nextLine = lyricLines.lyricLines[lineIndex + 1];
		if (!nextLine) {
			editLyricLines((state) => {
				const targetLine = state.lyricLines[lineIndex];
				if (!targetLine) return;
				if (targetLine.endTimeLink) delete targetLine.endTimeLink;
			});
			return;
		}
		if (nextLine.startTime === line.endTime) return;
		editLyricLines((state) => {
			const targetLine = state.lyricLines[lineIndex + 1];
			if (!targetLine) return;
			targetLine.startTime = line.endTime;
		});
	}, [endTimeLinked, editLyricLines, line.endTime, lineIndex, lyricLines]);
	useEffect(() => {
		const linked = Boolean(line.endTimeLink);
		if (linked === endTimeLinked) return;
		setEndTimeLinked(linked);
	}, [endTimeLinked, line.endTimeLink]);

	const suggestedRomans = useMemo(() => {
		if (!enablePrediction || !predictRomanization) {
			return [];
		}

		try {
			return predictRomanization(
				line.words.map((word) => toPluginWord(word, false)),
				line.romanLyric || "",
			);
		} catch {
			// A failing provider must not break line rendering.
			return [];
		}
	}, [line.romanLyric, line.words, enablePrediction, predictRomanization]);

	const onToggleEndTimeLink = useCallback(
		(evt: React.MouseEvent<HTMLButtonElement>) => {
			evt.preventDefault();
			evt.stopPropagation();
			if (endTimeLinked) {
				setEndTimeLinked(false);
				originalEndTimeRef.current = null;
				originalNextStartTimeRef.current = null;
				editLyricLines((state) => {
					const targetLine = state.lyricLines[lineIndex];
					if (!targetLine) return;
					const linkInfo = targetLine.endTimeLink;
					if (!linkInfo) return;
					if (
						typeof linkInfo.originalEndTime !== "number" ||
						!Number.isFinite(linkInfo.originalEndTime)
					) {
						delete targetLine.endTimeLink;
						return;
					}
					targetLine.endTime = linkInfo.originalEndTime;
					const nextTarget = state.lyricLines[lineIndex + 1];
					if (
						nextTarget &&
						Number.isFinite(linkInfo.originalNextStartTime ?? Number.NaN)
					) {
						nextTarget.startTime =
							linkInfo.originalNextStartTime ?? nextTarget.startTime;
					}
					delete targetLine.endTimeLink;
				});
				return;
			}
			const nextLine = lyricLines.lyricLines[lineIndex + 1];
			if (!nextLine) return;
			originalEndTimeRef.current = line.endTime;
			originalNextStartTimeRef.current = nextLine?.startTime ?? null;
			editLyricLines((state) => {
				const targetLine = state.lyricLines[lineIndex];
				if (!targetLine) return;
				const nextTarget = state.lyricLines[lineIndex + 1];
				if (!nextTarget) return;
				const originalEndTime =
					targetLine.endTimeLink?.originalEndTime ?? targetLine.endTime;
				const originalNextStartTime =
					targetLine.endTimeLink?.originalNextStartTime ??
					nextTarget.startTime ??
					null;
				const desiredEndTime = nextTarget.startTime ?? targetLine.endTime;
				targetLine.endTimeLink = {
					originalEndTime,
					originalNextStartTime,
				};
				targetLine.endTime = desiredEndTime;
				nextTarget.startTime = desiredEndTime;
			});
			setEndTimeLinked(true);
		},
		[editLyricLines, endTimeLinked, line.endTime, lineIndex, lyricLines],
	);

	return (
		<>
			<LyricLineScroller
				lineAtom={lineAtom}
				wordsContainer={wordsContainerRef.current}
				editingRomanWordIndex={editingRomanWordIndex}
			/>
			{enableInsert && (
				<Button
					mx="2"
					my="1"
					variant="soft"
					size="1"
					style={{
						width: "calc(100% - var(--space-4))",
					}}
					onClick={() => {
						editLyricLines((state) => {
							state.lyricLines.splice(lineIndex, 0, newLyricLine());
						});
						// setInsertMode(InsertMode.None);
						setEnableInsert(false);
					}}
				>
					{t("lyricLineView.insertLine", "在此插入新行")}
				</Button>
			)}
			<ContextMenu.Root
				onOpenChange={(opened) => {
					if (opened) {
						if (!store.get(selectedLinesAtom).has(line.id)) {
							store.set(selectedLinesAtom, new Set([line.id]));
						}
					}
				}}
			>
				<ContextMenu.Trigger disabled={toolMode !== ToolMode.Edit}>
					<Flex
						mx="2"
						my="1"
						direction="row"
						data-part="lyric-line"
						className={classNames(
							styles.lyricLine,
							lineSelected && styles.selected,
							toolMode === ToolMode.Sync && styles.sync,
							toolMode === ToolMode.Edit && styles.edit,
							line.ignoreSync && styles.ignoreSync,
							hasError && toolMode === ToolMode.Edit && styles.error,
						)}
						align="center"
						gapX="4"
						data-line-id={line.id}
						data-absolute-index={lineIndex}
						data-is-dragged={isDragged}
						onPointerDown={(evt) => {
							onPointerDown(evt, line.id, lineIndex);
						}}
						asChild
					>
						<div>
							<Flex direction="column" align="center" justify="center" ml="3">
								<Text
									className={classNames(
										styles.lineNumber,
										line.ignoreSync && styles.ignored,
									)}
									align="center"
									color="gray"
								>
									{displayNumber}
								</Text>
								{line.isBG && <VideoBackgroundEffectFilled color="#4466FF" />}
								{line.isDuet && <TextAlignRightFilled color="#44AA33" />}
							</Flex>
							<div
								className={classNames(
									styles.lyricLineContainer,
									toolMode === ToolMode.Edit && styles.edit,
									toolMode === ToolMode.Sync && styles.sync,
								)}
							>
								<div
									className={classNames(
										styles.lyricWordsContainer,
										toolMode === ToolMode.Edit && styles.edit,
										toolMode === ToolMode.Sync && styles.sync,
										!showTimestamps && styles.hideTimestamps,
									)}
									ref={wordsContainerRef}
								>
									{words.map((wordAtom, wi) => {
										const word = store.get(wordAtom);
										return (
											<Fragment key={`word-${word.id}`}>
												{enableInsert && (
													<IconButton
														size="1"
														variant="soft"
														onClick={(evt) => {
															evt.preventDefault();
															evt.stopPropagation();
															editLyricLines((state) => {
																state.lyricLines[lineIndex].words.splice(
																	wi,
																	0,
																	newLyricWord(),
																);
															});
														}}
													>
														<AddFilled />
													</IconButton>
												)}
												<Flex
													direction="column"
													align="stretch"
													gap="3"
													data-word-index={wi}
													className={styles.wordGroup}
													onPointerDown={(e) => e.stopPropagation()}
												>
													<Flex align="center" gap="1">
														<LyricWordView
															wordAtom={wordAtom}
															wordIndex={wi}
															line={line}
															lineIndex={lineIndex}
														/>
														<WordAdornments targetId={word.id} />
													</Flex>
													{toolMode === ToolMode.Edit &&
														showWordRomanizationInput && (
															<RomanWordView
																wordAtom={wordAtom}
																wordIndex={wi}
																editingIndexAtom={editingRomanWordIndexAtom}
																suggestedRoman={suggestedRomans[wi]}
															/>
														)}
												</Flex>
											</Fragment>
										);
									})}
									{enableInsert && (
										<IconButton
											size="1"
											variant="soft"
											onClick={(evt) => {
												evt.preventDefault();
												evt.stopPropagation();
												editLyricLines((state) => {
													state.lyricLines[lineIndex].words.push(
														newLyricWord(),
													);
												});
											}}
										>
											<AddFilled />
										</IconButton>
									)}
									{toolMode === ToolMode.Edit && (
										<TextField.Root
											placeholder={t("lyricLineView.insertWord", "插入单词…")}
											className={classNames(
												styles.insertWordField,
												words.length === 0 && styles.empty,
											)}
											style={{
												alignSelf: "center",
											}}
											onKeyDown={(evt) => {
												if (evt.key === "Enter") {
													evt.preventDefault();
													evt.stopPropagation();
													const text = evt.currentTarget.value;
													editLyricLines((state) => {
														const newWord = newLyricWord();
														applyWordTextInput(newWord, text, "insert");
														state.lyricLines[lineIndex].words.push(newWord);
													});
													evt.currentTarget.value = "";
												}
											}}
											onPointerDown={(e) => e.stopPropagation()}
										/>
									)}
								</div>
								{toolMode === ToolMode.Edit && (
									<>
										{showTranslation && (
											<SubLineEdit
												lineAtom={lineAtom}
												lineIndex={lineIndex}
												type="translatedLyric"
											/>
										)}
										{showRomanization && (
											<SubLineEdit
												lineAtom={lineAtom}
												lineIndex={lineIndex}
												type="romanLyric"
											/>
										)}
									</>
								)}
							</div>
							<LineAdornments targetId={line.id} />
							{toolMode === ToolMode.Edit && (
								<Flex p="3">
									<IconButton
										size="1"
										variant={enableInsert ? "solid" : "soft"}
										onClick={(evt) => {
											evt.preventDefault();
											evt.stopPropagation();
											setEnableInsert((v) => !v);
										}}
									>
										<AddFilled />
									</IconButton>
								</Flex>
							)}
							{toolMode === ToolMode.Sync && showTimestamps && (
								<Flex pr="3" gap="1" direction="column" align="stretch">
									<div className={styles.startTime} ref={startTimeRef}>
										{msToTimestamp(line.startTime)}
									</div>
									<button
										type="button"
										className={classNames(styles.endTime, styles.endTimeButton)}
										ref={endTimeRef}
										onClick={onToggleEndTimeLink}
									>
										<span
											style={{
												display: "inline-flex",
												alignItems: "center",
											}}
										>
											{endTimeLinked ? (
												<LinkMultiple20Regular />
											) : showEndTimeAsDuration ? (
												`+${line.endTime - line.startTime}ms`
											) : (
												msToTimestamp(line.endTime)
											)}
										</span>
									</button>
								</Flex>
							)}
						</div>
					</Flex>
				</ContextMenu.Trigger>
				<ContextMenu.Content>
					<LyricLineMenu lineIndex={lineIndex} />
				</ContextMenu.Content>
			</ContextMenu.Root>
			{enableInsert && (
				<Button
					mx="2"
					my="1"
					variant="soft"
					size="1"
					style={{
						width: "calc(100% - var(--space-4))",
					}}
					onClick={() => {
						editLyricLines((state) => {
							state.lyricLines.splice(lineIndex + 1, 0, newLyricLine());
						});
						// setInsertMode(InsertMode.None);
						setEnableInsert(false);
					}}
				>
					{t("lyricLineView.insertLine", "在此插入新行")}
				</Button>
			)}
		</>
	);
});
