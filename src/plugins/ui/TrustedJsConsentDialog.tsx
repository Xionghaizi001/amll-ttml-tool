import { PersonWarning24Regular } from "@fluentui/react-icons";
import { AlertDialog, Badge, Button, Flex, Link, Text } from "@radix-ui/themes";
import { useCallback, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { trustedJsConsentService } from "$/plugins/trusted/trusted-consent-service";

/**
 * Trusted-js admission prompt. Portals to body (outside every theme slot)
 * and carries data-amll-protected, so no theme can cover or restyle it.
 *
 * The wording is the tier's contract and must stay honest: a trusted-js
 * plugin is NOT sandboxed — it acts as the user inside the app (data and the
 * current login session), and on desktop it can additionally harm the system.
 * The host does not expose credential text as an API, but same-realm code may
 * still reach browser-visible state. Do not
 * soften this text; it is what makes the consent meaningful.
 */
export const TrustedJsConsentDialog = () => {
	const request = useSyncExternalStore(
		useCallback(
			(listener: () => void) => trustedJsConsentService.subscribe(listener),
			[],
		),
		trustedJsConsentService.getSnapshot,
	);
	const { t } = useTranslation();
	if (request === null) return null;
	return (
		<AlertDialog.Root open>
			<AlertDialog.Content
				size="2"
				maxWidth="480px"
				data-amll-protected
				data-amll-modal-size="small"
			>
				<AlertDialog.Title>
					<Flex align="center" gap="2">
						<PersonWarning24Regular />
						{t("plugins.trustedConsent.title", "加载 JS 插件")}
					</Flex>
				</AlertDialog.Title>
				<AlertDialog.Description size="2">
					{t(
						"plugins.trustedConsent.description",
						"第三方插件有可能危害你的设备和数据安全，确认安装吗？",
					)}
					{request.tier === "desktop" &&
						` ${t(
							"plugins.trustedConsent.desktopWarning",
							"在桌面应用中，它还可能危害你的系统。请像“安装一个软件”一样对待它。",
						)}`}
				</AlertDialog.Description>
				<Flex direction="column" gap="2" my="3">
					<Flex align="center" gap="2">
						<Text weight="bold">{request.name}</Text>
						<Badge color="gray">{request.version}</Badge>
					</Flex>
					<Text size="1" color="gray">
						{request.pluginId}
					</Text>
					{request.description && <Text size="2">{request.description}</Text>}
					{request.capabilities?.includes("ui.notify") && (
						<Text size="2">
							{t("plugins.trustedConsent.notifications", "请求权限：通知")}
						</Text>
					)}
					{request.capabilities?.includes("models.inference") && (
						<Text size="2">
							{t(
								"plugins.trustedConsent.modelInference",
								"请求权限：在桌面端查看本地模型列表、请求你导入模型并运行推理。推理会占用处理器、内存或显存。",
							)}
						</Text>
					)}
					{request.networkDomains && request.networkDomains.length > 0 && (
						<Text size="2">
							{t("pluginStore.networkDomains", "请求访问域名：{domains}", {
								domains: request.networkDomains.join("、"),
							})}
						</Text>
					)}
					<Flex direction="column" gap="1" mt="1">
						<Text size="2" weight="bold">
							{t("plugins.trustedConsent.source", "来源")}
						</Text>
						<Text size="1" color="gray">
							{request.author ??
								t("plugins.trustedConsent.unknownAuthor", "未署名作者")}
						</Text>
						{request.providerName && (
							<Text size="1" color="gray">
								{request.providerName}
							</Text>
						)}
						{request.homepage && (
							<Link size="1" href={request.homepage} target="_blank">
								{request.homepage}
							</Link>
						)}
					</Flex>
				</Flex>
				<Flex gap="3" justify="end">
					<AlertDialog.Cancel>
						<Button
							variant="soft"
							color="gray"
							onClick={() =>
								trustedJsConsentService.complete(request.requestId, false)
							}
						>
							{t("plugins.trustedConsent.decline", "不加载")}
						</Button>
					</AlertDialog.Cancel>
					<AlertDialog.Action>
						<Button
							color="red"
							onClick={() =>
								trustedJsConsentService.complete(request.requestId, true)
							}
						>
							{t("plugins.trustedConsent.accept", "信任并加载")}
						</Button>
					</AlertDialog.Action>
				</Flex>
			</AlertDialog.Content>
		</AlertDialog.Root>
	);
};
