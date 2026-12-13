import { useSetAtom } from "jotai";
import { useCallback, useEffect, useRef } from "react";
import type { AudioRuntimePort } from "$/modules/audio/ports/audio-runtime";
import {
	bpmStateAtom,
	analyzedBpmStateAtom,
	pcmDataReadyAtom,
} from "$/modules/audio/states";
import { browserAudioRuntime } from "$/platform/audio/BrowserAudioRuntime";

interface UseWaveformAnalyzerProps {
	audioFile: Blob | null;
	wsContainerRef: React.RefObject<HTMLDivElement | null>;
	canvasRef: React.RefObject<HTMLCanvasElement | null>;
	sliderWidthPx: number;
	engineState: string;
}

export const useWaveformAnalyzer = (
	{
		audioFile,
		wsContainerRef,
		canvasRef,
		sliderWidthPx,
		engineState,
	}: UseWaveformAnalyzerProps,
	runtime: AudioRuntimePort = browserAudioRuntime,
) => {
	const setPcmDataReady = useSetAtom(pcmDataReadyAtom);
	const setCurrentBpm = useSetAtom(bpmStateAtom);
	const setAnalyzedBpm = useSetAtom(analyzedBpmStateAtom);
	const setBpmState = useCallback(
		(state: import("../states").BpmState) => {
			setAnalyzedBpm(state);
			setCurrentBpm(state);
		},
		[setAnalyzedBpm, setCurrentBpm],
	);

	const analyzerWorkerRef = useRef<Worker | null>(null);
	const rendererWorkerRef = useRef<Worker | null>(null);
	const offscreenTransferred = useRef(false);

	useEffect(() => {
		rendererWorkerRef.current = runtime.createWaveformRendererWorker();
		return () => {
			rendererWorkerRef.current?.terminate();
		};
	}, [runtime]);

	useEffect(() => {
		if (!audioFile || audioFile.size === 0) {
			setBpmState({ status: "idle" });
			rendererWorkerRef.current?.postMessage({ type: "CLEAR" });
			return;
		}

		if (
			!rendererWorkerRef.current ||
			!canvasRef.current ||
			!wsContainerRef.current
		)
			return;

		if (analyzerWorkerRef.current) {
			analyzerWorkerRef.current.terminate();
			analyzerWorkerRef.current = null;
		}

		setPcmDataReady(false);
		setBpmState({ status: "analyzing" });

		if (!offscreenTransferred.current) {
			const offscreen = canvasRef.current.transferControlToOffscreen();
			const styles = getComputedStyle(wsContainerRef.current);
			const waveColor =
				styles.getPropertyValue("--accent-a4").trim() || "#00ffa21e";

			rendererWorkerRef.current.postMessage(
				{
					type: "INIT_CANVAS",
					payload: {
						canvas: offscreen,
						width: wsContainerRef.current.clientWidth,
						height: wsContainerRef.current.clientHeight,
						dpr: window.devicePixelRatio || 1,
						color: waveColor,
					},
				},
				[offscreen],
			);
			offscreenTransferred.current = true;
		}

		rendererWorkerRef.current.postMessage({ type: "CLEAR" });

		const mc = new MessageChannel();
		rendererWorkerRef.current.postMessage(
			{ type: "NEW_PORT", payload: { port: mc.port2 } },
			[mc.port2],
		);

		analyzerWorkerRef.current = runtime.createAnalyzerWorker();
		analyzerWorkerRef.current.onmessage = (e) => {
			if (e.data.type === "PCM_READY") {
				setPcmDataReady(true);
			} else if (e.data.type === "ANALYZE_DONE") {
				if (e.data.payload?.bpmResult) {
					setBpmState({
						status: "completed",
						result: e.data.payload.bpmResult,
						calculationTime: e.data.payload.calculationTime,
					});
				} else if (e.data.payload?.error) {
					setBpmState({ status: "error", error: e.data.payload.error });
				}

				// 分析完销毁以便腾出内存
				analyzerWorkerRef.current?.terminate();
				analyzerWorkerRef.current = null;
			} else if (e.data.type === "ANALYZE_ERROR") {
				setBpmState({
					status: "error",
					error: e.data.payload?.error || "Unknown analysis error",
				});
				analyzerWorkerRef.current?.terminate();
				analyzerWorkerRef.current = null;
			}
		};

		analyzerWorkerRef.current.postMessage(
			{
				type: "INIT",
				payload: {
					file: audioFile,
					ffmpegWasmUrl: runtime.analyzerWasmUrl,
					port: mc.port1,
				},
			},
			[mc.port1],
		);
	}, [
		audioFile,
		setPcmDataReady,
		setBpmState,
		canvasRef,
		wsContainerRef,
		runtime,
	]);

	// 处理窗口大小变化并触发防抖重绘
	useEffect(() => {
		if (
			sliderWidthPx > 0 &&
			rendererWorkerRef.current &&
			wsContainerRef.current
		) {
			const timeoutId = setTimeout(() => {
				if (!wsContainerRef.current || !rendererWorkerRef.current) return;
				const styles = getComputedStyle(wsContainerRef.current);
				const waveColor =
					styles.getPropertyValue("--accent-a4").trim() || "#00ffa21e";

				rendererWorkerRef.current.postMessage({
					type: "RESIZE",
					payload: {
						width: sliderWidthPx,
						height: wsContainerRef.current.clientHeight,
						dpr: window.devicePixelRatio || 1,
						color: waveColor,
					},
				});
			}, 1000);
			return () => clearTimeout(timeoutId);
		}
	}, [sliderWidthPx, wsContainerRef]);

	// 如果音频引擎销毁了，或者音频引擎出错了，清空掉波形图
	useEffect(() => {
		if (engineState === "idle" && rendererWorkerRef.current) {
			rendererWorkerRef.current.postMessage({ type: "CLEAR" });
		}
	}, [engineState]);
};
