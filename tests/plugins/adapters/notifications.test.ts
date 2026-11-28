import { toast as popupToast } from "react-toastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	notify,
	notifyPlugin,
	registerNotificationHandler,
	toast,
} from "$/plugins/adapters/notifications";
import { commandRegistry } from "$/modules/keyboard/registry";
import { createRealTrustedHost } from "../trusted/real-host-fixture";

vi.mock("react-toastify", () => ({
	toast: {
		info: vi.fn(),
		success: vi.fn(),
		warning: vi.fn(),
		error: vi.fn(),
		isActive: vi.fn(),
		update: vi.fn(),
	},
}));

let dispose: (() => void) | undefined;
afterEach(() => {
	dispose?.();
	dispose = undefined;
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

describe("notification routing", () => {
	it("drops undeclared notifications before they reach either presentation, and warns only for dev plugins", () => {
		const handler = vi.fn(() => true);
		dispose = registerNotificationHandler(handler);
		const alert = vi.fn();
		const executeCommand = vi.fn();
		vi.stubGlobal("window", { alert });
		notifyPlugin(
			{ level: "info", message: "no permission" },
			{ pluginId: "p", capabilities: [], executeCommand },
		);
		expect(alert).not.toHaveBeenCalled();
		notifyPlugin(
			{ level: "info", message: "dev" },
			{ pluginId: "p", capabilities: [], development: true, executeCommand },
		);
		expect(alert).toHaveBeenCalledExactlyOnceWith(
			"你的插件发送了一条通知，但被丢弃了。请让你的插件申请通知权限。",
		);
		expect(handler).not.toHaveBeenCalled();
		expect(popupToast.info).not.toHaveBeenCalled();
	});

	it("routes notice actions through the sending plugin's command port", async () => {
		const handler = vi.fn<Parameters<typeof registerNotificationHandler>[0]>(
			() => true,
		);
		dispose = registerNotificationHandler(handler);
		const executeCommand = vi.fn(async () => "ran");
		const { host, handle } = createRealTrustedHost({
			pluginId: "sender",
			capabilities: ["ui.notify"],
			ports: { notify: notifyPlugin, executeCommand },
		});
		host.ui.notify({
			id: "job",
			level: "warning",
			message: "Preparing",
			persistent: true,
			progress: 0,
			clearOnComplete: true,
			actions: [
				{
					label: "Retry",
					icon: "↻",
					commandId: "other.retry",
					args: { job: 1 },
				},
			],
		});
		const notice = handler.mock.calls[0]?.[0];
		expect(notice).toMatchObject({
			source: "sender",
			key: JSON.stringify(["sender", "job"]),
			level: "warning",
			persistent: true,
			progress: 0,
			clearOnComplete: true,
		});
		expect(executeCommand).not.toHaveBeenCalled();
		const action = notice?.actions?.[0];
		expect(action).toMatchObject({ label: "Retry", icon: "↻" });
		await expect(action?.run()).resolves.toBe("ran");
		expect(executeCommand).toHaveBeenCalledExactlyOnceWith("other.retry", {
			job: 1,
		});
		handle.dispose();
		await expect(action?.run()).rejects.toThrow("disposed");
		expect(executeCommand).toHaveBeenCalledTimes(1);
	});

	it("uses the command registry for application actions and rejects invalid notification fields", async () => {
		const handler = vi.fn<Parameters<typeof registerNotificationHandler>[0]>(
			() => true,
		);
		dispose = registerNotificationHandler(handler);
		const run = vi.fn();
		const command = commandRegistry.register({
			id: "app.testNotification",
			handler: run,
			source: { kind: "builtin", id: "test" },
		});
		try {
			const action = { label: "Open", commandId: "app.testNotification" };
			notify({
				level: "error",
				message: "Invalid",
				actions: [action, action, action, action],
			});
			notify({ level: "error", message: "Invalid", progress: 2 });
			expect(handler).not.toHaveBeenCalled();
			notify({ level: "info", message: "Ready", actions: [action] });
			expect(handler.mock.calls[0]?.[0].source).toBe("$app");
			await handler.mock.calls[0]?.[0].actions?.[0]?.run();
			expect(run).toHaveBeenCalledTimes(1);
		} finally {
			command.dispose();
		}
	});

	it("keeps a fallback popup locked until the same notice reaches completion", () => {
		const notice = {
			id: "job",
			level: "info",
			message: "Working",
			persistent: true,
			clearOnComplete: true,
		} as const;
		const key = JSON.stringify(["$app", "job"]);
		notify({ ...notice, progress: 0 });
		expect(popupToast.info).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				toastId: key,
				closeButton: false,
				autoClose: false,
			}),
		);
		vi.mocked(popupToast.isActive).mockReturnValueOnce(true);
		notify({ ...notice, level: "success", progress: 1 });
		expect(popupToast.update).toHaveBeenCalledWith(
			key,
			expect.objectContaining({ type: "success", closeButton: null }),
		);
	});

	it("routes a manifest-authorized SDK notice through the center, and restores popups on unload", () => {
		const handler = vi.fn(() => true);
		const provider = createRealTrustedHost({
			pluginId: "builtin.notification-center",
			ports: { registerNotificationHandler },
		});
		provider.host.notificationCenter.registerHandler(handler);
		dispose = provider.handle.dispose;
		const { host, handle } = createRealTrustedHost({
			pluginId: "p",
			capabilities: ["ui.notify"],
			ports: { notify: notifyPlugin },
		});
		host.ui.notify({ level: "info", message: "hello", detail: "detail" });
		expect(handler).toHaveBeenCalledWith(
			expect.objectContaining({
				content: "hello",
				detail: "detail",
				source: "p",
			}),
		);
		expect(popupToast.info).not.toHaveBeenCalled();
		provider.handle.dispose();
		host.ui.notify({ level: "info", message: "fallback" });
		expect(popupToast.info).toHaveBeenCalledWith("fallback\n(p)", {
			autoClose: undefined,
		});
		handle.dispose();
	});

	it("retains actionable application notices while the default popup remains enabled", () => {
		const handler = vi.fn(() => false);
		dispose = registerNotificationHandler(handler);
		const content = () => "update";
		const onClick = vi.fn();
		toast.info(content, { onClick });
		expect(handler).toHaveBeenCalledWith(
			expect.objectContaining({ content, onClick, source: "$app" }),
		);
		expect(popupToast.info).toHaveBeenCalledWith(content, { onClick });
	});

	it("falls back when a provider fails and rejects invalid SDK payloads", () => {
		dispose = registerNotificationHandler(() => {
			throw new Error("broken provider");
		});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		toast.error("keep this error visible");
		expect(popupToast.error).toHaveBeenCalledWith(
			"keep this error visible",
			undefined,
		);
		notifyPlugin({ level: "invalid", message: "bad" } as never, {
			pluginId: "p",
			capabilities: ["ui.notify"],
			executeCommand: vi.fn(),
		});
		error.mockRestore();
	});
});
