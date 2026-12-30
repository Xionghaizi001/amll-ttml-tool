import {
	FILE_EXTENSION_WILDCARD_WARNING,
	type PluginDocumentV0,
} from "@amll-ttml-tool/plugin-api";
import { MockTrustedJsHost } from "@amll-ttml-tool/plugin-sdk-js/testing";
import { describe, expect, it, vi } from "vitest";

const fixture = (): PluginDocumentV0 => ({
	revision: 0,
	lines: [
		{
			id: "line-1",
			words: [
				{
					id: "word-1",
					text: "hi",
					startTime: 0,
					endTime: 50,
					emptyBeat: 0,
					romanText: "",
				},
			],
			translation: "",
			romanization: "",
			isBackground: false,
			isDuet: false,
			startTime: 0,
			endTime: 50,
			ignoreSync: false,
		},
	],
	metadata: [],
});

describe("MockTrustedJsHost", () => {
	it("releases scripted sessions, including opens that finish after disposal", async () => {
		const dispose = vi.fn(async () => {});
		const host = new MockTrustedJsHost({
			pluginId: "p",
			capabilities: ["models.inference"],
			models: {
				openEmbeddingSession: async (modelId) => ({
					ok: true,
					value: {
						modelId,
						sessionId: modelId,
						dimensions: 1,
						embed: async () => ({
							ok: true,
							value: { dimensions: 1, vectors: [Float32Array.of(1)] },
						}),
						dispose,
					},
				}),
			},
		});
		const first = await host.models.openEmbeddingSession("first");
		if (!first.ok) throw new Error(first.error.message);
		await first.value.dispose();
		await host.models.openEmbeddingSession("second");
		const pending = host.models.openEmbeddingSession("third");
		host.dispose();
		await expect(pending).resolves.toMatchObject({
			ok: false,
			error: { code: "cancelled" },
		});
		expect(dispose).toHaveBeenCalledTimes(3);
	});

	it("scripts selected file access and invalidates handles when a document is replaced", async () => {
		const host = new MockTrustedJsHost({
			pluginId: "p",
			capabilities: ["files.local"],
			onOpenFile: () => ({ name: "weights.bin", bytes: Uint8Array.of(1, 2, 3).buffer }),
		});
		const file = (await host.files.open("readwrite"))!;
		await expect(file.readChunk(2, 2)).resolves.toEqual(Uint8Array.of(3).buffer);
		await file.write(Uint8Array.of(4, 5).buffer);
		await expect(file.readChunk(0, 4)).resolves.toEqual(Uint8Array.of(4, 5).buffer);
		await host.project.importDocument({ lines: [], metadata: [] }, "Replace");
		await expect(file.readChunk(0, 1)).rejects.toThrow("closed");
	});

	it("uses the declared extensions unless the request supplies its own list", async () => {
		const onOpenFile = vi.fn(() => ({ name: "weights.GGUF", bytes: new ArrayBuffer(0) }));
		const onShowForm = vi.fn<NonNullable<ConstructorParameters<typeof MockTrustedJsHost>[0]["onShowForm"]>>()
			.mockReturnValueOnce({ submitted: false })
			.mockReturnValueOnce({ submitted: true, values: {} });
		const host = new MockTrustedJsHost({
			pluginId: "p",
			capabilities: ["files.local"],
			fileExtensions: [".ONNX"],
			development: true,
			onOpenFile,
			onShowForm,
		});
		await expect(host.files.open("read")).rejects.toThrow("extension");
		expect(onOpenFile).toHaveBeenLastCalledWith("read", ["onnx"]);
		await expect(host.files.open({ extensions: [".GGUF"] })).resolves.toMatchObject({ name: "weights.GGUF" });
		expect(onOpenFile).toHaveBeenLastCalledWith("read", ["gguf"]);
		await expect(host.files.open({ extensions: ["*.*"] })).resolves.toBeNull();
		expect(onOpenFile).toHaveBeenCalledTimes(2);
		expect(onShowForm).toHaveBeenLastCalledWith(expect.objectContaining({ description: FILE_EXTENSION_WILDCARD_WARNING }));
		await expect(host.files.open({ extensions: ["*.*"] })).resolves.toMatchObject({ name: "weights.GGUF" });
		expect(onOpenFile).toHaveBeenLastCalledWith("read", undefined);
	});

	it("commits one edit as one revision and undoes it as one record", () => {
		const host = new MockTrustedJsHost({ pluginId: "p", document: fixture() });
		const changes = vi.fn();
		host.document.onChanged(changes);

		const result = host.document.applyEdit(
			[
				{ op: "updateLine", lineId: "line-1", patch: { startTime: 10 } },
				{ op: "updateWord", wordId: "word-1", patch: { startTime: 10 } },
			],
			"Two ops",
			{ expectedRevision: 0 },
		);
		expect(result).toEqual({ ok: true, value: { revision: 1, appliedOps: 2 } });
		expect(host.document.revision).toBe(1);
		expect(host.edits).toEqual([
			{ label: "Two ops", appliedOps: 2, revision: 1 },
		]);
		expect(changes).toHaveBeenCalledWith(
			expect.objectContaining({
				revision: 1,
				source: "plugin",
				sourcePluginId: "p",
				changedLineIds: ["line-1"],
				changedWordIds: ["word-1"],
			}),
		);

		expect(host.undo()).toBe(true);
		expect(host.document.readSnapshot().lines[0].startTime).toBe(0);
		expect(host.document.revision).toBe(2);
		expect(host.undo()).toBe(false);
	});

	it("rejects stale revisions and unknown ids without touching the document", () => {
		const host = new MockTrustedJsHost({ pluginId: "p", document: fixture() });
		const before = host.document.readSnapshot();
		expect(
			host.document.applyEdit([], "stale", { expectedRevision: 5 }),
		).toMatchObject({ ok: false, error: { code: "revision-conflict" } });
		expect(
			host.document.applyEdit(
				[{ op: "removeLine", lineId: "missing" }],
				"missing",
			),
		).toMatchObject({ ok: false, error: { code: "not-found" } });
		expect(host.document.readSnapshot()).toEqual(before);
		expect(host.edits).toHaveLength(0);
	});

	it("enforces the plugin namespace and disposes registrations like the host scope", async () => {
		const host = new MockTrustedJsHost({ pluginId: "p" });
		expect(() =>
			host.commands.register({ id: "other.cmd", handler: () => undefined }),
		).toThrow(/namespace/);
		expect(() =>
			host.menus.register({ command: "other.cmd", menu: "menu.edit" }),
		).toThrow(/namespace/);
		expect(() =>
			host.formats.register({
				formatId: "other.fmt",
				title: "x",
				extensions: ["x"],
				exporter: () => "",
			}),
		).toThrow(/namespace/);

		const handler = vi.fn();
		const command = host.commands.register({ id: "p.cmd", handler });
		host.menus.register({ command: "p.cmd", menu: "menu.tool" });
		await host.executeCommand("p.cmd", { n: 1 });
		expect(handler).toHaveBeenCalledWith({ n: 1 });
		expect(host.getMenus("menu.tool")).toHaveLength(1);

		command.dispose();
		expect(host.getCommandIds()).toEqual([]);
		host.dispose();
		expect(host.getMenus()).toEqual([]);
	});

	it("caps title bar actions per plugin and isolates kv storage", async () => {
		const host = new MockTrustedJsHost({ pluginId: "p" });
		const icon = {
			source: "@fluentui/react-icons",
			name: "AddRegular",
		} as const;
		for (let index = 0; index < 3; index += 1)
			host.titleBarActions.register({
				command: `p.cmd${index}`,
				icon,
				tooltip: "t",
			});
		expect(() =>
			host.titleBarActions.register({ command: "p.cmd3", icon, tooltip: "t" }),
		).toThrow(/more than 3/);

		await host.storage.kv.set("a", { deep: [1, 2] });
		await host.storage.kv.set("b", true);
		expect(await host.storage.kv.get("a")).toEqual({ deep: [1, 2] });
		expect(await host.storage.kv.keys()).toEqual(["a", "b"]);
		await host.storage.kv.delete("a");
		expect(await host.storage.kv.get("a")).toBeNull();
	});

	it("scripts forms and records notifications", async () => {
		const host = new MockTrustedJsHost({
			pluginId: "p",
			capabilities: ["ui.notify"],
			onShowForm: () => ({ submitted: true, values: { amount: 3 } }),
		});
		const result = await host.ui.showForm({ title: "t", fields: [] });
		expect(result).toEqual({ submitted: true, values: { amount: 3 } });
		expect(host.shownForms).toHaveLength(1);
		host.ui.notify({ level: "info", message: "hello" });
		expect(host.notifications).toEqual([{ level: "info", message: "hello" }]);
	});
	it("drops notifications without ui.notify, including in development", () => {
		const host = new MockTrustedJsHost({ pluginId: "p" });
		host.ui.notify({ level: "info", message: "hidden" });
		expect(host.notifications).toEqual([]);
	});

	it("resolves its string table against a scripted locale", () => {
		const host = new MockTrustedJsHost({
			pluginId: "mock.i18n",
			strings: { count: { default: "{n} lines", "zh-CN": "{n} 行" } },
		});
		expect(host.i18n.locale).toBe("en");
		expect(host.i18n.t("count", { n: 2 })).toBe("2 lines");
		const listener = vi.fn();
		host.i18n.onLocaleChanged(listener);
		host.setLocale("zh-CN");
		expect(listener).toHaveBeenCalledWith("zh-CN");
		expect(host.i18n.t("count", { n: 2 })).toBe("2 行");
		expect(host.i18n.t("absent")).toBe("absent");
	});
});

it("rejects obsolete form controls before exposing them to the UI callback", async () => {
	const host = new MockTrustedJsHost({ pluginId: "p" });
	await expect(
		host.ui.showForm({
			title: "Offset",
			fields: [
				{ kind: "number", key: "amount", label: "Offset", control: "stepper" },
			],
		} as never),
	).rejects.toThrow("Invalid form schema");
	expect(host.shownForms).toHaveLength(0);
});

it("reveals existing lines, emits selection and rejects invalid/disposed requests", () => {
	const host = new MockTrustedJsHost({
		pluginId: "p",
		document: fixture(),
		selection: { lineIds: [], wordIds: ["word-1"] },
	});
	const changed = vi.fn();
	host.selection.onChanged(changed);
	host.editor.revealLine("line-1");
	expect(host.selection.get()).toEqual({ lineIds: ["line-1"], wordIds: [] });
	expect(changed).toHaveBeenCalledOnce();
	expect(host.revealedLines).toEqual(["line-1"]);
	expect(host.document.revision).toBe(0);
	expect(() => host.editor.revealLine("missing")).toThrow();
	expect(changed).toHaveBeenCalledOnce();
	host.dispose();
	expect(() => host.editor.revealLine("line-1")).toThrow("disposed");
});
