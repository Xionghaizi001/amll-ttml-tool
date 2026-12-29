import { describe, expect, it, vi } from "vitest";
import { createRealTrustedHost } from "../trusted/real-host-fixture";
import { loadedAudioAtom } from "$/modules/audio/states";
import { globalStore } from "$/states/store";
import { defaultAudioRouteAtom, processProviderAudioAtom } from "$/plugins/trusted/audio-processors";
import { CommandRegistry } from "$/kernel/commands";
import { ExtensionRegistry, type ExtensionScope } from "$/kernel/extensions";
import { LyricFormatHandledError } from "$/kernel/formats";
import type { HostOpenedFile } from "$/kernel/platform";
import type { TTMLLyric } from "$/types/ttml";
import type { DocumentTransactionMeta } from "$/kernel/editor/EditorDocumentService";
import { LyricFileFlow, type ConfirmRequest } from "$/plugins/adapters/lyric-file-flow";

const emptyLyric = (): TTMLLyric => ({ lyricLines: [], metadata: [] });

const sampleLyric = (): TTMLLyric =>
	({
		lyricLines: [
			{
				id: "l1",
				words: [
					{
						id: "w1",
						word: "Hello",
						startTime: 1000,
						endTime: 2000,
						obscene: false,
						emptyBeat: 0,
						romanWord: "",
					},
				],
				translatedLyric: "",
				romanLyric: "",
				isBG: false,
				isDuet: false,
				startTime: 1000,
				endTime: 2000,
				ignoreSync: false,
			},
		],
		metadata: [],
	}) as unknown as TTMLLyric;

interface HarnessOptions {
	loadAudio?: (file: File) => Promise<TTMLLyric["metadata"]>;
	dirty?: boolean;
	document?: TTMLLyric;
	saveFileName?: string;
	pickFile?: () => Promise<HostOpenedFile | null>;
	pickSaveFile?: () => Promise<HostOpenedFile | null>;
}

const createHarness = (options: HarnessOptions = {}) => {
	const registry = new ExtensionRegistry(new CommandRegistry());
	const scope: ExtensionScope = registry.createScope({
		kind: "builtin",
		id: "core.formats",
		trusted: true,
	});
	const state = {
		document: options.document ?? emptyLyric(),
		saveFileName: options.saveFileName ?? "lyric.ttml",
		projectId: "initial",
		selectionCleared: 0,
		replaced: [] as { document: TTMLLyric; meta: DocumentTransactionMeta }[],
		saved: [] as { fileName: string; content: string; mimeType?: string }[],
		confirms: [] as ConfirmRequest[],
		errors: [] as string[],
		warnings: [] as string[],
	};
	const flow = new LyricFileFlow({
		documents: {
			getRevision: () => 7,
			readSnapshot: () => state.document,
			replace: (document, meta) => {
				state.replaced.push({ document, meta });
				state.document = document;
			},
			transact: (_meta, updater) => updater(state.document),
		},
		formats: registry.contributions,
		picker: { pickFile: options.pickFile ?? (async () => null) },
		saver: {
			pickSaveFile: options.pickSaveFile,
			saveTextFile: async (input) => {
				state.saved.push(input);
			},
		},
		loadAudio: options.loadAudio ?? (async () => []),
		listProjects: async () => [],
		getDefaultAuthor: () => ({ githubId: "", githubLogin: "" }),
		getSaveFileName: () => state.saveFileName,
		setSaveFileName: (fileName) => {
			state.saveFileName = fileName;
		},
		setProjectId: (projectId) => {
			state.projectId = projectId;
		},
		clearSelection: () => {
			state.selectionCleared += 1;
		},
		isDirty: () => options.dirty ?? false,
		requestConfirm: (request) => state.confirms.push(request),
		notifyError: (message) => state.errors.push(message),
		notifyWarning: (message) => state.warnings.push(message),
		translate: (_key, fallback) => fallback,
		generateId: () => "generated-id",
		logDebug: () => undefined,
		logError: () => undefined,
	});
	return { registry, scope, state, flow };
};

describe("LyricFileFlow", () => {
	it("applies the default route to drops and picks, and optionally to plugin loads", async () => {
		const loadAudio = vi.fn(async (_file: File) => []);
		const local = new File(["input"], "local.mp3");
		const { flow } = createHarness({
			loadAudio,
			pickFile: async () => ({ name: local.name, asFile: async () => local, text: () => local.text() }),
		});
		const { host: { audio }, handle } = createRealTrustedHost({
			pluginId: "scope", ports: { loadAudio: (file) => flow.loadAudio(file) },
		});
		const previous = globalStore.get(defaultAudioRouteAtom);
		const include = globalStore.get(processProviderAudioAtom);
		try {
			const file = { name: "plugin.mp3", data: new ArrayBuffer(2) };
			audio.registerProcessor({
				processorId: "convert", name: "Convert",
				supports: { inputExtensions: ["mp3"], outputExtensions: ["wav"] },
				async process() { return { ok: true, file: { ...file, name: "converted.wav" } }; },
			});
			globalStore.set(defaultAudioRouteAtom, ["convert"]);
			expect(include).toBe(true);
			const source = { kind: "platform-track", platformId: "test.music", trackId: "1" } as const;
			audio.registerProvider({
				providerId: "music", name: "Music",
				supports: { platformIds: [source.platformId], quality: ["Hi-Res"] },
				fetch: async () => ({ ok: true, file, source, providerId: "music" }),
			});
			const request = { source, steps: ["fetch", "load"] } as const;
			await expect(audio.acquire!(request)).resolves.toMatchObject({ ok: true, file: { name: "converted.wav" } });
			await expect(audio.acquire!({ source, steps: ["fetch", "process", "load"], route: [] }))
				.resolves.toMatchObject({ ok: true, file: { name: "plugin.mp3" } });
			await audio.load(file);
			globalStore.set(processProviderAudioAtom, false);
			await expect(audio.acquire!(request)).resolves.toMatchObject({ ok: true, file: { name: "plugin.mp3" } });
			await audio.load(file);
			await flow.loadOpenedAudio(local, []);
			flow.openTransferredFile(local);
			await flow.openWithPicker();
			await vi.waitFor(() => expect(loadAudio.mock.calls.map(([f]) => f.name)).toEqual([
				"converted.wav", "plugin.mp3", "converted.wav", "plugin.mp3",
				"plugin.mp3", "local.mp3", "converted.wav", "converted.wav",
			]));
		} finally {
			globalStore.set(defaultAudioRouteAtom, previous);
			globalStore.set(processProviderAudioAtom, include);
			handle.dispose();
		}
	});
	it("merges decoded tags, releases audio and reloads only the main file on reset", async () => {
		const closeContext = vi.fn(async () => {});
		vi.doMock("$/platform/audio/BrowserAudioRuntime", () => ({
			browserAudioRuntime: {
				audioEngineAssets: {},
				createAudioContext: () => ({
					close: closeContext,
					createGain: () => ({ gain: {}, connect: vi.fn(), disconnect: vi.fn() }),
					destination: { maxChannelCount: 2 },
					sampleRate: 48000,
				}),
			},
		}));
		const { audioEngine } = await import("$/modules/audio/audio-engine");
		const { AudioRenderer, DecoderWorkerClient } = await import("$/modules/ffmpeg/core");
		vi.spyOn(AudioRenderer.prototype, "initialize").mockResolvedValue(undefined);
		vi.spyOn(AudioRenderer.prototype, "bindQueue").mockResolvedValue(undefined);
		const decode = vi.spyOn(DecoderWorkerClient.prototype, "init");
		const terminate = vi.fn();
		vi.stubGlobal("fetch", async () => new Response(new Uint8Array([0, 97, 115, 109])));
		vi.stubGlobal("Worker", class {
			onmessage?: (event: MessageEvent) => void;
			postMessage({ type }: { type: string }) {
				if (type !== "INIT") return;
				const data = decode.mock.calls.length !== 2
					? { type: "INIT_DONE", payload: { duration: 42, metadata: { title: "From tags", artist: "Artist" } } }
					: { type: "DECODE_ERROR", error: "decode failed" };
				this.onmessage?.(new MessageEvent("message", { data }));
			}
			terminate = terminate;
		});
		const { flow, state } = createHarness({
			loadAudio: (file) => audioEngine.loadMusic(file),
		});
		state.document.metadata.push({ key: "musicName", value: ["Edited"] });
		const { host: { audio }, handle } = createRealTrustedHost({
			pluginId: "acquire-load",
			ports: { loadAudio: (file) => flow.loadAudio(file) },
		});
		const source = { kind: "platform-track", platformId: "com.example.music", trackId: "01" } as const;
		const request = { source, steps: ["fetch", "load"] } as const;
		const previous = globalStore.get(loadedAudioAtom);
		try {
			audio.registerProvider({
				providerId: "music", name: "Music",
				supports: { platformIds: [source.platformId], quality: ["标准"] },
				fetch: async () => ({
					ok: true, source, providerId: "music",
					file: { name: "song.mp3", data: new ArrayBuffer(8) },
				}),
			});
			await expect(audio.acquire!(request)).resolves.toMatchObject({
				ok: true, completedSteps: request.steps, providerId: "music", source,
			});
			const loaded = globalStore.get(loadedAudioAtom);
			expect(loaded).toBe(decode.mock.calls[0][0]);
			expect(state.document.metadata).toEqual([
				{ key: "musicName", value: ["Edited"] },
				{ key: "artists", value: ["Artist"] },
			]);
			await expect(audio.acquire!(request)).resolves.toMatchObject({
				ok: false, failedStep: "load", completedSteps: ["fetch"],
				error: { message: "decode failed" },
			});
			expect(globalStore.get(loadedAudioAtom).size).toBe(0);
			expect(audioEngine.musicLoaded).toBe(false);
			expect(audioEngine.musicDuration).toBe(0);
			expect(decode).toHaveBeenCalledTimes(2);
			expect(terminate.mock.invocationCallOrder[0]).toBeLessThan(decode.mock.invocationCallOrder[1]);

			await audioEngine.loadMusic(decode.mock.calls[0][0]);
			expect(audioEngine.musicDuration).toBe(42);
			audioEngine.closeMusic();
			expect(terminate).toHaveBeenCalledTimes(3);
			expect(globalStore.get(loadedAudioAtom).size).toBe(0);
			expect(audioEngine.audioTrackMetadata.titles).toEqual([]);
			expect(audioEngine.musicDuration).toBe(0);

			const oldContext = audioEngine.ctx;
			await audioEngine.resetAudioServices();
			expect(closeContext).toHaveBeenCalledOnce();
			expect(audioEngine.ctx).not.toBe(oldContext);
			expect(globalStore.get(loadedAudioAtom)).toBe(loaded);
			audioEngine.registerTrack({ id: "extra", name: "Extra", owner: "test" });
			await audioEngine.loadTrack("extra", new File(["track"], "extra.mp3"));
			await audioEngine.resetAudioServices();
			expect(terminate).toHaveBeenCalledTimes(5);
			expect(audioEngine.getTracks()).toMatchObject([{ id: "extra", loaded: false }]);
			expect(globalStore.get(loadedAudioAtom)).toBe(loaded);
			expect(audioEngine.musicLoaded).toBe(true);
			expect(audioEngine.musicPlaying).toBe(false);
			audioEngine.unregisterTrack("extra");
			const pending = new File(["pending"], "pending.mp3");
			const interrupted = expect(audioEngine.loadMusic(pending)).rejects.toThrow();
			await audioEngine.resetAudioServices();
			await interrupted;
			expect(globalStore.get(loadedAudioAtom)).toBe(pending);

			const resetting = audioEngine.resetAudioServices();
			const newer = new File(["newer"], "newer.mp3");
			await Promise.all([resetting, audioEngine.loadMusic(newer)]);
			expect(globalStore.get(loadedAudioAtom)).toBe(newer);
			audioEngine.closeMusic();
		} finally {
			handle.dispose();
			globalStore.set(loadedAudioAtom, previous);
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
			vi.doUnmock("$/platform/audio/BrowserAudioRuntime");
		}
	});

	it("imports a lyric source through its provider as one replace transaction", async () => {
		const { scope, state, flow } = createHarness();
		const parsed = sampleLyric();
		scope.registerFormatProvider({
			formatId: "lrc",
			title: "LyRiC",
			extensions: ["lrc"],
			importer: () => parsed,
		});

		flow.openLyricSource({ name: "song.lrc", text: async () => "[raw]" });
		await vi.waitFor(() => expect(state.replaced).toHaveLength(1));

		expect(state.replaced[0].meta).toEqual({
			source: "user",
			label: "Import lyric file",
			expectedRevision: 7,
		});
		expect(state.replaced[0].document).toBe(parsed);
		expect(state.projectId).toBe("generated-id");
		expect(state.selectionCleared).toBe(1);
		expect(state.saveFileName).toBe("song.lrc");
		expect(state.errors).toEqual([]);
	});

	it("gates dirty documents behind one confirmation dialog", async () => {
		const { scope, state, flow } = createHarness({ dirty: true });
		scope.registerFormatProvider({
			formatId: "lrc",
			title: "LyRiC",
			extensions: ["lrc"],
			importer: () => sampleLyric(),
		});

		flow.openLyricSource({ name: "song.lrc", text: async () => "" });
		expect(state.confirms).toHaveLength(1);
		expect(state.replaced).toHaveLength(0);

		state.confirms[0].onConfirm();
		await vi.waitFor(() => expect(state.replaced).toHaveLength(1));
	});

	it("resolves the discard prompt with the user's answer", async () => {
		const texts = { title: "t", description: "d" };
		expect(await createHarness().flow.confirmDiscard(texts)).toBe(true);
		const { state, flow } = createHarness({ dirty: true });
		const kept = flow.confirmDiscard(texts);
		state.confirms[0].onCancel?.();
		expect(await kept).toBe(false);
		const discarded = flow.confirmDiscard(texts);
		state.confirms[1].onConfirm();
		expect(await discarded).toBe(true);
	});

	it("rejects unsupported extensions with a user-facing error", async () => {
		const { state, flow } = createHarness();
		flow.openLyricSource({ name: "song.krc", text: async () => "" });
		await vi.waitFor(() => expect(state.errors).toHaveLength(1));
		expect(state.errors[0]).toContain("不支持的文件格式");
		expect(state.replaced).toHaveLength(0);
	});

	it("skips the generic toast when a provider already surfaced the error", async () => {
		const { scope, state, flow } = createHarness();
		scope.registerFormatProvider({
			formatId: "handled",
			title: "Handled",
			extensions: ["handled"],
			importer: () => {
				throw new LyricFormatHandledError("already shown");
			},
		});
		scope.registerFormatProvider({
			formatId: "broken",
			title: "Broken",
			extensions: ["broken"],
			importer: () => {
				throw new Error("parse failed");
			},
		});

		flow.openLyricSource({ name: "a.handled", text: async () => "" });
		flow.openLyricSource({ name: "a.broken", text: async () => "" });
		await vi.waitFor(() => expect(state.errors).toHaveLength(1));
		expect(state.errors[0]).toBe("打开文件失败");
		expect(state.replaced).toHaveLength(0);
	});

	it("validates exports and derives the export file name", async () => {
		const { scope, state, flow } = createHarness({
			document: sampleLyric(),
			saveFileName: "Artist - Song.ttml",
		});
		const exporter = vi.fn(() => "[00:01.00]Hello");
		scope.registerFormatProvider({
			formatId: "lrc",
			title: "LyRiC",
			extensions: ["lrc"],
			exporter,
		});

		await flow.exportDocumentAs("lrc");
		expect(state.saved).toEqual([
			{
				fileName: "Artist - Song.lrc",
				content: "[00:01.00]Hello",
				mimeType: undefined,
			},
		]);
		expect(exporter).toHaveBeenCalledWith({
			lyric: state.document,
			fileName: "Artist - Song.lrc",
		});
	});

	it("blocks exporting an empty document", async () => {
		const { scope, state, flow } = createHarness();
		scope.registerFormatProvider({
			formatId: "lrc",
			title: "LyRiC",
			extensions: ["lrc"],
			exporter: () => "text",
		});
		await flow.exportDocumentAs("lrc");
		expect(state.warnings).toHaveLength(1);
		expect(state.saved).toHaveLength(0);
	});

	it("reports export failures and rejects empty output", async () => {
		const { scope, state, flow } = createHarness({ document: sampleLyric() });
		scope.registerFormatProvider({
			formatId: "broken",
			title: "Broken",
			extensions: ["broken"],
			exporter: () => {
				throw new Error("stringify failed");
			},
		});
		scope.registerFormatProvider({
			formatId: "empty",
			title: "Empty",
			extensions: ["empty"],
			exporter: () => "",
		});
		scope.registerFormatProvider({
			formatId: "handled",
			title: "Handled",
			extensions: ["handledx"],
			exporter: () => {
				throw new LyricFormatHandledError("already shown");
			},
		});

		await flow.exportDocumentAs("broken");
		await flow.exportDocumentAs("empty");
		await flow.exportDocumentAs("handled");
		expect(state.errors).toHaveLength(2);
		expect(state.saved).toHaveLength(0);
	});

	it("saves the document with the host-native provider and keeps the file name", async () => {
		const { scope, state, flow } = createHarness();
		scope.registerFormatProvider({
			formatId: "ttml",
			title: "TTML",
			extensions: ["ttml"],
			mimeType: "text/xml",
			hostNative: true,
			importer: () => emptyLyric(),
			exporter: () => "<tt/>",
		});

		// 与旧保存行为一致：允许保存空文档。
		await flow.saveDocumentToFile();
		expect(state.saved).toEqual([
			{ fileName: "lyric.ttml", content: "<tt/>", mimeType: "text/xml" },
		]);
		await expect(flow.serializeNativeDocument()).resolves.toBe("<tt/>");
	});

	it("returns null from native serialization without a native provider", async () => {
		const { flow } = createHarness();
		await expect(flow.serializeNativeDocument()).resolves.toBeNull();
	});

	it("keeps the source through cancelled opens and releases it on replacement", async () => {
		const source = {
			name: "opened.ttml",
			text: async () => "<tt/>",
			write: vi.fn(async () => undefined),
			close: vi.fn(async () => undefined),
		};
		const destination = { ...source, name: "new.ttml", write: vi.fn(async () => undefined) };
		const pickSaveFile = vi.fn(async () => destination);
		const { scope, state, flow } = createHarness({ dirty: true, pickSaveFile });
		scope.registerFormatProvider({
			formatId: "ttml",
			title: "TTML",
			extensions: ["ttml"],
			hostNative: true,
			importer: emptyLyric,
			exporter: () => "<tt/>",
		});
		flow.openLyricSource(source);
		state.confirms[0].onConfirm();
		await vi.waitFor(() => expect(state.replaced).toHaveLength(1));
		const cancelledClose = vi.fn(async () => undefined);
		flow.openLyricSource({ ...source, name: "other.ttml", close: cancelledClose });
		state.confirms[1].onCancel?.();
		expect(cancelledClose).toHaveBeenCalledOnce();
		await flow.saveDocumentToFile();
		expect(source.write).toHaveBeenCalledWith("<tt/>");
		expect(pickSaveFile).not.toHaveBeenCalled();
		flow.newDocument();
		state.confirms[2].onConfirm();
		expect(source.close).toHaveBeenCalledOnce();
		await flow.saveDocumentToFile();
		await flow.saveDocumentToFile();
		expect(pickSaveFile).toHaveBeenCalledOnce();
		expect(destination.write).toHaveBeenCalledTimes(2);
	});

	it("imports through the picker with the provider forced", async () => {
		const picked: HostOpenedFile = {
			name: "anything.txt",
			text: async () => "[raw]",
		};
		const { scope, state, flow } = createHarness({
			pickFile: async () => picked,
		});
		scope.registerFormatProvider({
			formatId: "lrc",
			title: "LyRiC",
			extensions: ["lrc"],
			importer: () => sampleLyric(),
		});

		await flow.importWithPicker("lrc");
		await vi.waitFor(() => expect(state.replaced).toHaveLength(1));
		expect(state.saveFileName).toBe("anything.txt");
	});

	it("creates a new document with reset project id and file name", () => {
		const { state, flow } = createHarness({
			document: sampleLyric(),
			saveFileName: "Artist - Song.ttml",
		});
		flow.newDocument();
		expect(state.replaced).toHaveLength(1);
		expect(state.replaced[0].document).toEqual(emptyLyric());
		expect(state.replaced[0].meta.label).toBe("New lyric document");
		expect(state.projectId).toBe("generated-id");
		expect(state.saveFileName).toBe("lyric.ttml");
		expect(state.selectionCleared).toBe(1);
	});
});

 it("does not commit a plugin import cancelled during asynchronous project lookup", async () => {
  const { flow, state } = createHarness();
  const controller = new AbortController();
  const pending = flow.commitImportedLyric(sampleLyric(), {label:"Import",signal:controller.signal});
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(state.replaced).toEqual([]);
  expect(state.projectId).toBe("initial");
  expect(state.selectionCleared).toBe(0);
 });
