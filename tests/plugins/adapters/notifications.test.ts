import { toast as popupToast } from "react-toastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	notifyPlugin,
	registerNotificationHandler,
	toast,
} from "$/plugins/adapters/notifications";
import { createRealTrustedHost } from "../trusted/real-host-fixture";

vi.mock("react-toastify", () => ({
	toast: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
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
		vi.stubGlobal("window", { alert });
		notifyPlugin(
			{ level: "info", message: "no permission" },
			{ pluginId: "p", capabilities: [] },
		);
		expect(alert).not.toHaveBeenCalled();
		notifyPlugin(
			{ level: "info", message: "dev" },
			{ pluginId: "p", capabilities: [], development: true },
		);
		expect(alert).toHaveBeenCalledExactlyOnceWith(
			"你的插件发送了一条通知，但被丢弃了。请让你的插件申请通知权限。",
		);
		expect(handler).not.toHaveBeenCalled();
		expect(popupToast.info).not.toHaveBeenCalled();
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
			expect.objectContaining({ content, onClick }),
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
		});
		error.mockRestore();
	});
});
