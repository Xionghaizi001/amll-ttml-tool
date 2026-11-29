import type { TrustedJsViewV0 } from "@amll-ttml-tool/plugin-sdk-js";
import { atom, createStore } from "jotai/vanilla";
import { describe, expect, it, vi } from "vitest";
import { EditorDocumentAtomAdapter } from "$/plugins/adapters/editor-document";
import type { TrustedJsHostPorts } from "$/plugins/trusted/trusted-js-host-api";
import { declarativeFormService } from "$/plugins/ui/declarative-form-service";
import { createRealTrustedHost } from "./real-host-fixture";

const View = (() => null) as unknown as TrustedJsViewV0;

describe("createTrustedJsHost (real host over the SDK surface)", () => {
	it.each([true, false])("filters file selection and warns about wildcards only in development (%s)", async (development) => {
		const session = new AbortController();
		const close = vi.fn(async () => undefined);
		const file = { name: "weights.BIN", text: async () => "", readChunk: async () => new ArrayBuffer(0), close };
		const pickFile = vi.fn<TrustedJsHostPorts["files"]["pickFile"]>().mockResolvedValue(file);
		const { host } = createRealTrustedHost({
			pluginId: "files-test",
			capabilities: ["files.local"],
			fileExtensions: [".BIN", "bin"],
			development,
			ports: { files: { getDocumentSessionSignal: () => session.signal, pickFile } },
		});
		try {
			const original = await host.files.open();
			expect(original?.name).toBe("weights.BIN");
			expect(pickFile.mock.calls[0]?.[0]).toEqual({ writable: false, extensions: ["bin"] });
			await expect(host.files.open({ extensions: ["../bin"] })).rejects.toThrow(TypeError);
			expect(pickFile).toHaveBeenCalledOnce();
			await expect(host.files.open({ extensions: ["onnx"] })).rejects.toThrow("does not match");
			expect(pickFile.mock.calls[1]?.[0]).toEqual({ writable: false, extensions: ["onnx"] });
			expect(close).toHaveBeenCalledOnce();
			await expect(original?.readChunk(0, 1)).resolves.toEqual(new ArrayBuffer(0));
			await expect(host.files.open({ extensions: ["*.*"] })).resolves.toMatchObject({ name: "weights.BIN" });
			expect(pickFile.mock.calls[2]?.[0]).toEqual({ writable: false, extensions: undefined });
			expect(pickFile.mock.calls.map((call) => call[3])).toEqual([false, false, development]);
		} finally {
			session.abort();
		}
	});

	it("gates file access and revokes the selected file on document replacement", async () => {
		const documentSession = new AbortController();
		const readChunk = vi.fn(async () => Uint8Array.of(3, 4).buffer);
		const write = vi.fn(async () => undefined);
		const closeFirst = vi.fn(async () => undefined);
		const closeSecond = vi.fn(async () => undefined);
		const pickFile = vi.fn<TrustedJsHostPorts["files"]["pickFile"]>()
			.mockResolvedValueOnce({ name: "model.bin", text: async () => "", readChunk, write, close: closeFirst })
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ name: "settings.bin", text: async () => "", readChunk, write, close: closeSecond });
		const ports = { files: { getDocumentSessionSignal: () => documentSession.signal, pickFile } };
		const denied = createRealTrustedHost({ pluginId: "denied", ports });
		await expect(denied.host.files.open()).rejects.toThrow("files.local");
		expect(pickFile).not.toHaveBeenCalled();

		const { host } = createRealTrustedHost({ pluginId: "allowed", capabilities: ["files.local"], ports });
		const model = await host.files.open();
		if (!model) throw new Error("missing selected model");
		await expect(model.readChunk(64, 2)).resolves.toEqual(Uint8Array.of(3, 4).buffer);
		expect(readChunk).toHaveBeenCalledWith(64, 2);
		await expect(model.write("no")).rejects.toThrow("read-only");
		await expect(host.files.open("readwrite")).resolves.toBeNull();
		expect(closeFirst).not.toHaveBeenCalled();

		const writable = await host.files.open("readwrite");
		if (!writable) throw new Error("missing selected file");
		await expect(model.readChunk(0, 2)).rejects.toThrow("expired");
		expect(closeFirst).toHaveBeenCalledOnce();
		const bytes = Uint8Array.of(255).buffer;
		await writable.write(bytes);
		expect(write).toHaveBeenCalledWith(bytes);
		documentSession.abort();
		await expect(writable.write(bytes)).rejects.toThrow("expired");
		expect(closeSecond).toHaveBeenCalledOnce();
	});

	it("registers namespaced SDK titlebar slots and root settings, then removes them with the scope", () => {
		const { host, scope, extensions } = createRealTrustedHost({
			pluginId: "p",
		});
		host.titleBarActions.registerView({
			id: "p.titlebar",
			title: "Panel",
			view: View,
			slot: "before-title",
			order: 12,
		});
		host.views.registerView({
			id: "p.settings",
			kind: "settings-view",
			title: "Settings",
			view: View,
			settingsPlacement: "root",
		});
		expect(
			extensions.contributions.getTrustedViews("titlebar-group")[0],
		).toMatchObject({ titleBarSlot: "before-title", order: 12 });
		expect(
			extensions.contributions.getTrustedViews("settings-view")[0],
		).toMatchObject({ settingsPlacement: "root" });
		expect(() =>
			host.titleBarActions.registerView({
				id: "foreign.titlebar",
				title: "Invalid",
				view: View,
			}),
		).toThrow("namespace");
		expect(() => host.notificationCenter.registerHandler(() => true)).toThrow(
			"reserved",
		);
		expect(() => host.notificationCenter.getSources()).toThrow("reserved");
		scope.dispose();
		expect(extensions.contributions.getTrustedViews("titlebar-group")).toEqual(
			[],
		);
		expect(extensions.contributions.getTrustedViews("settings-view")).toEqual(
			[],
		);
	});

	it("releases notification source subscriptions when the provider unloads", () => {
		const unsubscribe = vi.fn();
		const subscribe = vi.fn(() => unsubscribe);
		const sources = [{ id: "$app", name: "Application" }];
		const { host, handle } = createRealTrustedHost({
			pluginId: "builtin.notification-center",
			ports: {
				getNotificationSources: () => sources,
				subscribeNotificationSources: subscribe,
			},
		});
		const listener = vi.fn();
		expect(host.notificationCenter.getSources()).toEqual(sources);
		host.notificationCenter.onSourcesChanged(listener);
		expect(subscribe).toHaveBeenCalledWith(listener);
		handle.dispose();
		expect(unsubscribe).toHaveBeenCalledOnce();
		expect(() => host.notificationCenter.getSources()).toThrow("disposed");
	});

	it.each(["dispose", "abort"])(
		"%s cancels forms and prevents stale host writes and subscriptions",
		async (action) => {
			const controller = new AbortController();
			const showForm = vi.fn<TrustedJsHostPorts["showForm"]>((schema, signal) =>
				declarativeFormService.showForm(schema, signal),
			);
			const { host, handle, service, kv, setSelection } = createRealTrustedHost(
				{
					pluginId: "p",
					signal: controller.signal,
					ports: { showForm },
				},
			);
			await host.storage.kv.set("keep", "original");
			const listener = vi.fn();
			host.document.onChanged(listener);
			host.selection.onChanged(listener);
			const form = host.ui.showForm({ title: "Old", fields: [] });
			const request = declarativeFormService.getSnapshot();
			if (!request) throw new Error("missing request");
			const continuation = form.then(() =>
				host.document.applyEdit(
					[
						{
							op: "updateLine",
							lineId: "line-1",
							patch: { translation: "stale" },
						},
					],
					"stale edit",
				),
			);
			if (action === "dispose") handle.dispose();
			else controller.abort();
			expect(declarativeFormService.getSnapshot()).toBeNull();
			declarativeFormService.complete(request.id, {
				submitted: true,
				values: {},
			});
			await expect(form).resolves.toEqual({ submitted: false });
			await expect(continuation).resolves.toMatchObject({
				ok: false,
				error: { code: "cancelled" },
			});
			expect(service.getRevision()).toBe(0);
			expect(service.readSnapshot().lyricLines[0].translatedLyric).toBe(
				"before",
			);
			expect(() => host.document.onChanged(listener)).toThrow("disposed");
			expect(() => host.selection.onChanged(listener)).toThrow("disposed");
			await expect(host.storage.kv.set("new", "stale")).rejects.toThrow(
				"disposed",
			);
			await expect(host.storage.kv.delete("keep")).rejects.toThrow("disposed");
			expect(kv.get("p")).toEqual({ keep: "original" });
			await expect(
				host.ui.showForm({ title: "Stale", fields: [] }),
			).resolves.toEqual({ submitted: false });
			expect(showForm).toHaveBeenCalledTimes(1);
			service.transact({ source: "user", label: "new edit" }, (draft) => {
				draft.lyricLines[0].translatedLyric = "new";
			});
			setSelection({ lineIds: ["line-1"], wordIds: [] });
			expect(listener).not.toHaveBeenCalled();
			handle.dispose();
		},
	);

	it("rejects registrations and UI effects from a disposed host", () => {
		const { host, handle, notifications } = createRealTrustedHost({
			pluginId: "p",
		});
		handle.dispose();
		for (const call of [
			() => host.commands.register({ id: "p.cmd", handler: () => undefined }),
			() => host.menus.register({ command: "p.cmd", menu: "menu.edit" }),
			() =>
				host.titleBarActions.register({
					command: "p.cmd",
					icon: { source: "@fluentui/react-icons", name: "AddRegular" },
					tooltip: "Run",
				}),
			() =>
				host.formats.register({
					formatId: "p.txt",
					title: "Text",
					extensions: ["txt"],
				}),
			() =>
				host.views.registerMode({
					modeId: "p.mode",
					title: "Mode",
					mainView: View,
				}),
			() =>
				host.views.registerView({
					id: "p.view",
					kind: "dialog-view",
					title: "View",
					view: View,
				}),
			() => host.ui.openView("p.view"),
			() => host.ui.notify({ level: "info", message: "stale" }),
		])
			expect(call).toThrow("disposed");
		expect(notifications).toEqual([]);
	});

	it("disposing an old host does not cancel a replacement host's form", async () => {
		const ports = {
			showForm: (schema, signal) =>
				declarativeFormService.showForm(schema, signal),
		} satisfies Partial<TrustedJsHostPorts>;
		const old = createRealTrustedHost({ pluginId: "p", ports });
		const current = createRealTrustedHost({ pluginId: "p", ports });
		const first = old.host.ui.showForm({ title: "Old", fields: [] });
		const second = current.host.ui.showForm({ title: "Current", fields: [] });
		old.handle.dispose();
		await expect(first).resolves.toEqual({ submitted: false });
		expect(declarativeFormService.getSnapshot()?.schema.title).toBe("Current");
		current.handle.dispose();
		await expect(second).resolves.toEqual({ submitted: false });
	});

	it.each(["throw", "reject"])(
		"isolates a document listener %s without interrupting publication",
		async (failure) => {
			const { host, handle, service } = createRealTrustedHost({
				pluginId: "p",
			});
			const store = createStore();
			const documentAtom = atom(service.readSnapshot());
			const adapter = new EditorDocumentAtomAdapter(
				store,
				documentAtom,
				service,
			);
			const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
			const error = new Error("listener failed");
			const failing = vi.fn(() => {
				if (failure === "reject") return Promise.reject(error);
				throw error;
			});
			const subscription = host.document.onChanged(failing);
			const nextListener = vi.fn();
			host.document.onChanged(nextListener);
			try {
				const event = adapter.transact(
					{ source: "user", label: "edit" },
					(draft) => {
						draft.lyricLines[0].translatedLyric = "after";
					},
				);
				expect(event?.revision).toBe(1);
				expect(nextListener).toHaveBeenCalledWith(
					expect.objectContaining({ revision: 1 }),
				);
				expect(store.get(documentAtom)).toEqual(service.readSnapshot());
				expect(store.get(documentAtom).lyricLines[0].translatedLyric).toBe(
					"after",
				);
				expect(
					host.document.applyEdit(
						[{ op: "updateLine", lineId: "line-2", patch: { startTime: 1 } }],
						"plugin edit",
					),
				).toEqual({ ok: true, value: { revision: 2, appliedOps: 1 } });
				await Promise.resolve();
				expect(warning).toHaveBeenCalledTimes(2);
				expect(warning).toHaveBeenCalledWith(
					"Plugin p document.onChanged failed",
					error,
				);
				subscription.dispose();
				adapter.undo();
				expect(failing).toHaveBeenCalledTimes(2);
				expect(nextListener).toHaveBeenCalledTimes(3);
			} finally {
				handle.dispose();
				adapter.dispose();
				warning.mockRestore();
			}
		},
	);

	it("projects the document with ruby and commits one labeled plugin transaction", () => {
		const { host, service } = createRealTrustedHost({ pluginId: "p" });
		const snapshot = host.document.readSnapshot();
		expect(snapshot.revision).toBe(0);
		expect(snapshot.lines[0].words[0].ruby).toEqual([
			{ text: "he", startTime: 100, endTime: 300 },
		]);
		expect("obscene" in snapshot.lines[0].words[0]).toBe(false);

		const events: unknown[] = [];
		service.subscribe((event) => events.push(event));
		const result = host.document.applyEdit(
			[
				{ op: "updateLine", lineId: "line-1", patch: { translation: "after" } },
				{ op: "updateWord", wordId: "word-1", patch: { startTime: 120 } },
			],
			"Two ops",
			{ expectedRevision: 0 },
		);
		expect(result).toEqual({ ok: true, value: { revision: 1, appliedOps: 2 } });
		expect(host.document.revision).toBe(1);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			transaction: { source: "plugin", pluginId: "p", label: "Two ops" },
		});
		// Internal fields the projection does not carry survive the write-back.
		expect(service.readSnapshot().lyricLines[0].words[0].obscene).toBe(false);
		expect(service.readSnapshot().lyricLines[0].words[0].ruby).toHaveLength(1);

		expect(
			host.document.applyEdit([], "stale", { expectedRevision: 0 }),
		).toMatchObject({ ok: false, error: { code: "revision-conflict" } });
		expect(host.document.applyEdit([], "unchecked")).toMatchObject({
			ok: true,
		});
	});

	it("delivers document changes to onChanged until the host handle is disposed", () => {
		const { host, handle, service } = createRealTrustedHost({ pluginId: "p" });
		const listener = vi.fn();
		host.document.onChanged(listener);
		host.document.applyEdit(
			[{ op: "updateLine", lineId: "line-2", patch: { startTime: 1 } }],
			"edit",
		);
		expect(listener).toHaveBeenCalledWith(
			expect.objectContaining({
				revision: 1,
				source: "plugin",
				sourcePluginId: "p",
				changedLineIds: ["line-2"],
			}),
		);
		handle.dispose();
		service.transact({ source: "user", label: "manual" }, (draft) => {
			draft.lyricLines[1].startTime = 2;
		});
		expect(listener).toHaveBeenCalledTimes(1);
	});

	it("wraps commands, menus and title bar actions in the namespaced scope", async () => {
		const { host, commands, extensions, scope, setSelection } =
			createRealTrustedHost({ pluginId: "p" });
		expect(() =>
			host.commands.register({ id: "other.cmd", handler: () => undefined }),
		).toThrow(/outside its own namespace/);

		const handler = vi.fn();
		host.commands.register({
			id: "p.cmd",
			title: "Cmd",
			enablement: "hasLineSelection",
			handler,
		});
		host.menus.register({ command: "p.cmd", menu: "menu.edit", order: 5 });
		host.titleBarActions.register({
			command: "p.cmd",
			icon: { source: "@fluentui/react-icons", name: "AddRegular" },
			tooltip: "run",
		});

		expect(commands.isEnabled("p.cmd")).toBe(false);
		await expect(commands.execute("p.cmd")).rejects.toThrow(/disabled/);
		setSelection({ lineIds: ["line-1"], wordIds: [] });
		expect(commands.isEnabled("p.cmd")).toBe(true);
		await commands.execute("p.cmd", { x: 1 });
		expect(handler).toHaveBeenCalledWith({ x: 1 });
		expect(extensions.contributions.getMenus("menu.edit")[0]).toMatchObject({
			commandId: "p.cmd",
			owner: { kind: "plugin", pluginId: "p", runtime: "trusted-js" },
		});
		expect(extensions.contributions.getTitleBarActions()).toHaveLength(1);

		scope.dispose();
		expect(commands.get("p.cmd")).toBeUndefined();
		expect(extensions.contributions.getMenus("menu.edit")).toHaveLength(0);
		expect(extensions.contributions.getTitleBarActions()).toHaveLength(0);
	});

	it("registers format providers converting through the v0 projection", async () => {
		const { host, extensions } = createRealTrustedHost({ pluginId: "p" });
		host.formats.register({
			formatId: "p.txt",
			title: "Text",
			extensions: ["txt"],
			importer: ({ text }) => ({
				lines: text.split("\n").map((content, index) => ({
					words: [
						{
							text: content,
							startTime: index * 100,
							endTime: index * 100 + 50,
							emptyBeat: 0,
							romanText: "",
						},
					],
					translation: "",
					romanization: "",
					isBackground: false,
					isDuet: false,
					startTime: index * 100,
					endTime: index * 100 + 50,
					ignoreSync: false,
				})),
				metadata: [{ key: "source", values: ["txt"] }],
			}),
			exporter: ({ document }) =>
				document.lines
					.map((line) => line.words.map((word) => word.text).join(""))
					.join("\n"),
		});
		const provider = extensions.contributions.getFormatProvider("p.txt");
		expect(provider?.owner).toMatchObject({ pluginId: "p", trusted: true });

		const imported = await provider?.importer?.({
			text: "a\nb",
			fileName: "x.txt",
		});
		expect(imported?.lyricLines.map((line) => line.words[0].word)).toEqual([
			"a",
			"b",
		]);
		// One allocator per import: the line id is assigned before its word ids.
		expect(imported?.lyricLines[0].id).toBe("test-1-line-1");
		expect(imported?.lyricLines[0].words[0].id).toBe("test-1-word-2");
		expect(imported?.lyricLines[1].id).toBe("test-1-line-3");
		expect(imported?.metadata).toEqual([{ key: "source", value: ["txt"] }]);

		const exported = await provider?.exporter?.({
			lyric: imported as NonNullable<typeof imported>,
			fileName: "y.txt",
		});
		expect(exported).toBe("a\nb");
	});

	it("registers trusted views and modes through the host mode entry", () => {
		const registerMode = vi.fn((scope, input) => scope.registerMode(input));
		const { host, extensions, scope } = createRealTrustedHost({
			pluginId: "p",
			ports: { registerMode },
		});
		host.views.registerMode({ modeId: "p-mode", title: "P", mainView: View });
		host.views.registerView({
			id: "p.side",
			kind: "sidebar",
			title: "Side",
			view: View,
		});
		expect(registerMode).toHaveBeenCalledTimes(1);
		expect(
			extensions.contributions.getModes().map((mode) => mode.modeId),
		).toEqual(["p-mode"]);
		expect(extensions.contributions.getTrustedViews("sidebar")).toHaveLength(1);
		scope.dispose();
		expect(extensions.contributions.getModes()).toHaveLength(0);
	});

	it("scopes kv storage to the plugin id and reads selection live", async () => {
		const { host, kv, setSelection } = createRealTrustedHost({ pluginId: "p" });
		await host.storage.kv.set("k", [1]);
		await host.storage.kv.set("z", "v");
		expect(kv.get("p")).toEqual({ k: [1], z: "v" });
		expect(await host.storage.kv.get("k")).toEqual([1]);
		expect(await host.storage.kv.keys()).toEqual(["k", "z"]);
		await host.storage.kv.delete("k");
		expect(await host.storage.kv.get("k")).toBeNull();

		expect(host.selection.get()).toEqual({ lineIds: [], wordIds: [] });
		setSelection({ lineIds: ["line-2"], wordIds: [] });
		expect(host.selection.get().lineIds).toEqual(["line-2"]);
	});

	it("reads the package string table at the live locale and drops locale listeners on dispose", () => {
		const { host, handle, setLocale, localeListenerCount } =
			createRealTrustedHost({
				pluginId: "p",
				locale: "zh-CN",
				strings: { greeting: { default: "Hello {name}", zh: "你好 {name}" } },
			});
		expect(host.i18n.locale).toBe("zh-CN");
		expect(host.i18n.t("greeting", { name: "A" })).toBe("你好 A");
		expect(host.i18n.t("missing")).toBe("missing");
		expect(host.i18n.t("toString")).toBe("toString");
		const listener = vi.fn(() => {
			throw new Error("plugin bug");
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		host.i18n.onLocaleChanged(listener);
		setLocale("en");
		expect(listener).toHaveBeenCalledWith("en");
		expect(host.i18n.t("greeting", { name: "A" })).toBe("Hello A");
		warn.mockRestore();
		handle.dispose();
		expect(localeListenerCount()).toBe(0);
		expect(() => host.i18n.onLocaleChanged(() => {})).toThrow();
	});
});
