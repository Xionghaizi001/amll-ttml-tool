import type { Capability, NotifyParams } from "@amll-ttml-tool/plugin-api";
import {
	NOTIFY_PARAMS_SCHEMA,
	validate,
} from "@amll-ttml-tool/plugin-api/schema";
import type {
	TrustedJsCommandsV0,
	TrustedJsNotificationV0,
} from "@amll-ttml-tool/plugin-sdk-js";
import { Button, Flex, IconButton, Progress } from "@radix-ui/themes";
import i18next from "i18next";
import { createElement, type MouseEvent, useState } from "react";
import { toast as popupToast, type ToastOptions } from "react-toastify";
import { commandRegistry } from "$/modules/keyboard/registry";

const APPLICATION_SOURCE = "$app";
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
	source: string,
	level: NotifyParams["level"],
	content: TrustedJsNotificationV0["content"],
	options?: ToastOptions,
	detail?: string,
	fields?: Omit<
		TrustedJsNotificationV0,
		"level" | "content" | "source" | "detail" | "onClick"
	>,
) => {
	const notice: TrustedJsNotificationV0 = {
		level,
		content,
		source,
		detail,
		onClick: options?.onClick,
		...fields,
	};
	try {
		if (handler?.(notice)) return;
	} catch (error) {
		console.error("Notification provider failed", error);
	}
	const popupContent =
		typeof content === "string"
			? [content, detail, source !== APPLICATION_SOURCE && `(${source})`]
					.filter(Boolean)
					.join("\n")
			: content;
	const hasProgress = notice.progress !== undefined;
	const hasActions = Boolean(notice.actions?.length);
	if (!notice.key && !notice.persistent && !hasProgress && !hasActions) {
		popupToast[level](popupContent, options);
		return;
	}
	const locked =
		notice.persistent && !(notice.clearOnComplete && notice.progress === 1);
	const render =
		hasProgress || hasActions
			? createElement(NotificationPopup, { notice, content: popupContent })
			: popupContent;
	const popupOptions: ToastOptions = {
		...options,
		toastId: notice.key,
		autoClose:
			locked || (hasProgress && notice.progress !== 1)
				? false
				: options?.autoClose,
	};
	const dismissOptions = {
		closeButton: false,
		closeOnClick: false,
		draggable: false,
	} as const;
	if (notice.key && popupToast.isActive(notice.key)) {
		popupToast.update(notice.key, {
			...popupOptions,
			autoClose: popupOptions.autoClose ?? null,
			...(locked
				? dismissOptions
				: { closeButton: null, closeOnClick: null, draggable: null }),
			render,
			type: level,
			delay: 0,
		});
	} else {
		popupToast[level](
			render,
			locked ? { ...popupOptions, ...dismissOptions } : popupOptions,
		);
	}
};

function NotificationPopup({
	notice,
	content,
}: {
	notice: TrustedJsNotificationV0;
	content: TrustedJsNotificationV0["content"];
}) {
	const [failed, setFailed] = useState(false);
	return createElement(
		Flex,
		{ direction: "column", gap: "2" },
		typeof content === "function" ? content() : content,
		notice.progress !== undefined &&
			createElement(Progress, {
				value: notice.progress * 100,
				"aria-label": i18next.t("notifications.progress", "Progress"),
			}),
		createElement(
			Flex,
			{ gap: "2", wrap: "wrap" },
			notice.actions?.map((action, index) => {
				const props = {
					key: index,
					size: "1" as const,
					variant: "soft" as const,
					onClick: (event: MouseEvent) => {
						event.stopPropagation();
						setFailed(false);
						void action.run().catch(() => setFailed(true));
					},
				};
				return action.icon
					? createElement(
							IconButton,
							{ ...props, "aria-label": action.label, title: action.label },
							action.icon,
						)
					: createElement(Button, props, action.label);
			}),
		),
		failed &&
			createElement(
				"span",
				{ role: "alert" },
				i18next.t(
					"notifications.actionFailed",
					"Could not run notification action.",
				),
			),
	);
}

const sendParams = (
	source: string,
	params: NotifyParams,
	execute: TrustedJsCommandsV0["execute"],
): void => {
	if (!validate<NotifyParams>(NOTIFY_PARAMS_SCHEMA, params).ok) return;
	send(
		source,
		params.level,
		params.message,
		{ autoClose: params.timeoutMs },
		params.detail,
		{
			key:
				params.id === undefined
					? undefined
					: JSON.stringify([source, params.id]),
			progress: params.progress,
			persistent: params.persistent,
			clearOnComplete: params.clearOnComplete,
			actions: params.actions?.map(({ label, icon, commandId, args }) => ({
				label,
				icon,
				run: async () => execute(commandId, args),
			})),
		},
	);
};

export const notify = (params: NotifyParams): void =>
	sendParams(APPLICATION_SOURCE, params, (id, args) =>
		commandRegistry.execute(id, args),
	);

export const notifyPlugin = (
	params: NotifyParams,
	source: {
		pluginId: string;
		capabilities: readonly Capability[];
		development?: boolean;
		executeCommand: TrustedJsCommandsV0["execute"];
	},
): void => {
	if (!source.capabilities.includes("ui.notify")) {
		if (source.development)
			window.alert(
				"你的插件发送了一条通知，但被丢弃了。请让你的插件申请通知权限。",
			);
		return;
	}
	sendParams(source.pluginId, params, source.executeCommand);
};

export const toast = {
	info: (content: TrustedJsNotificationV0["content"], options?: ToastOptions) =>
		send(APPLICATION_SOURCE, "info", content, options),
	success: (
		content: TrustedJsNotificationV0["content"],
		options?: ToastOptions,
	) => send(APPLICATION_SOURCE, "success", content, options),
	error: (
		content: TrustedJsNotificationV0["content"],
		options?: ToastOptions,
	) => send(APPLICATION_SOURCE, "error", content, options),
	warn: (content: TrustedJsNotificationV0["content"], options?: ToastOptions) =>
		send(APPLICATION_SOURCE, "warning", content, options),
};
