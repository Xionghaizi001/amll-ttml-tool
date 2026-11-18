import type { Capability, NotifyParams } from "@amll-ttml-tool/plugin-api";
import {
	NOTIFY_PARAMS_SCHEMA,
	validate,
} from "@amll-ttml-tool/plugin-api/schema";
import type { TrustedJsNotificationV0 } from "@amll-ttml-tool/plugin-sdk-js";
import { toast as popupToast, type ToastOptions } from "react-toastify";

let handler: ((notice: TrustedJsNotificationV0) => boolean) | undefined;

/** The notification-center provider owns presentation; unloading restores popups. */
export const registerNotificationHandler = (
	next: NonNullable<typeof handler>,
) => {
	if (handler) throw new Error("A notification provider is already registered");
	handler = next;
	return () => {
		if (handler === next) handler = undefined;
	};
};

const send = (
	level: NotifyParams["level"],
	content: TrustedJsNotificationV0["content"],
	options?: ToastOptions,
	source?: string,
	detail?: string,
) => {
	try {
		if (
			handler?.({ level, content, source, detail, onClick: options?.onClick })
		)
			return;
	} catch (error) {
		console.error("Notification provider failed", error);
	}
	popupToast[level](
		source
			? [content, detail, `(${source})`].filter(Boolean).join("\n")
			: content,
		options,
	);
};

export const notifyPlugin = (
	params: NotifyParams,
	source: {
		pluginId: string;
		capabilities: readonly Capability[];
		development?: boolean;
	},
): void => {
	if (!source.capabilities.includes("ui.notify")) {
		if (source.development)
			window.alert(
				"你的插件发送了一条通知，但被丢弃了。请让你的插件申请通知权限。",
			);
		return;
	}
	if (!validate<NotifyParams>(NOTIFY_PARAMS_SCHEMA, params).ok) return;
	send(
		params.level,
		params.message,
		{ autoClose: params.timeoutMs },
		source.pluginId,
		params.detail,
	);
};

export const toast = {
	info: (content: TrustedJsNotificationV0["content"], options?: ToastOptions) =>
		send("info", content, options),
	success: (
		content: TrustedJsNotificationV0["content"],
		options?: ToastOptions,
	) => send("success", content, options),
	error: (
		content: TrustedJsNotificationV0["content"],
		options?: ToastOptions,
	) => send("error", content, options),
	warn: (content: TrustedJsNotificationV0["content"], options?: ToastOptions) =>
		send("warning", content, options),
};
