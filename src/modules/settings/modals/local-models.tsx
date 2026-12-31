import {
	ArrowClockwise20Regular,
	DocumentAdd20Regular,
	FolderAdd20Regular,
	Gauge24Regular,
} from "@fluentui/react-icons";
import {
	AlertDialog,
	Badge,
	Button,
	Checkbox,
	Code,
	Flex,
	IconButton,
	Spinner,
	Switch,
	Text,
	TextField,
} from "@radix-ui/themes";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
	ModelRecord,
	ModelResult,
	TensorSpec,
} from "$/kernel/platform/models";
import {
	getModelAcceleration,
	modelRuntime,
	setModelAcceleration,
} from "$/platform/models";
import { toast } from "$/plugins/adapters/notifications";
import { SettingsGroup, SettingsRow } from "./SettingsGroup";

function signature(specs: readonly TensorSpec[]) {
	return specs
		.map(
			({ name, dtype, dims }) =>
				`${name} ${dtype}[${dims.map((d) => d ?? "?").join(", ")}]`,
		)
		.join(" · ");
}

function ModelDetails({ model }: { model: ModelRecord }) {
	const { t } = useTranslation();
	const { onnx, gguf } = model;
	const capabilities = {
		tensor: t("settings.models.tensor", "张量"),
		"text-generation": t("settings.models.text", "文本生成"),
		embedding: t("settings.models.embedding", "向量嵌入"),
		tokenizer: t("settings.models.tokenizer", "分词器"),
	};
	const status = {
		ready: t("settings.models.ready", "文件正常"),
		missing: t("settings.models.missing", "文件缺失"),
		invalid: t("settings.models.invalid", "文件无效"),
	};
	const size = model.totalBytes / 1024 ** 2;
	return (
		<>
			<Flex gap="1" wrap="wrap" align="center">
				<Badge>{model.format.toUpperCase()}</Badge>
				{model.capabilities.map((cap) => (
					<Badge key={cap} color="gray">
						{capabilities[cap]}
					</Badge>
				))}
				<Text size="1" color={model.status === "ready" ? "gray" : "red"}>
					{status[model.status]}
				</Text>
				<Text size="1" color="gray">
					·{" "}
					{model.importMode === "managed"
						? t("settings.models.managed", "托管副本")
						: t("settings.models.reference", "外部引用")}{" "}
					·{" "}
					{size >= 1024
						? `${(size / 1024).toFixed(2)} GiB`
						: `${size.toFixed(1)} MiB`}
				</Text>
			</Flex>
			{gguf && (
				<Text size="2" color="gray">
					{[
						gguf.architecture,
						t("settings.models.quantization", "量化") +
							" " +
							(gguf.quantization ?? "—"),
						t("settings.models.context", "上下文长度") +
							" " +
							(gguf.contextLength ?? "—"),
					]
						.filter(Boolean)
						.join(" · ")}
				</Text>
			)}
			{onnx &&
				(onnx.inputs.length || onnx.outputs.length ? (
					<Flex direction="column" gap="1">
						<Text size="1">
							{t("settings.models.inputs", "输入")}{" "}
							<Code variant="ghost" color="gray">
								{signature(onnx.inputs) || "—"}
							</Code>
						</Text>
						<Text size="1">
							{t("settings.models.outputs", "输出")}{" "}
							<Code variant="ghost" color="gray">
								{signature(onnx.outputs) || "—"}
							</Code>
						</Text>
					</Flex>
				) : (
					<Text size="1" color="gray">
						{t("settings.models.noSignature", "未读取到张量签名")}
					</Text>
				))}
			{model.tags.length > 0 && (
				<Flex wrap="wrap" gap="2">
					{model.tags.map((tag) => (
						<Text key={tag} size="1" color="gray">
							#{tag}
						</Text>
					))}
				</Flex>
			)}
		</>
	);
}

type Run = (action: () => Promise<ModelResult<unknown>>) => Promise<boolean>;

function ModelItem({
	model,
	count,
	run,
	busy,
}: {
	model: ModelRecord;
	count?: number;
	run: Run;
	busy: boolean;
}) {
	const { t } = useTranslation();
	const [editing, setEditing] = useState(false);
	const { modelId, name } = model;
	const [confirm, setConfirm] = useState<"unload" | "remove" | null>(null);
	const removing = confirm === "remove";
	return (
		<SettingsGroup>
			<Flex
				direction="column"
				gap="2"
				p="3"
				style={{ overflowWrap: "anywhere" }}
			>
				<Flex align="center" justify="between" gap="2" wrap="wrap">
					<Text weight="medium">{name}</Text>
					<Badge color={count ? "green" : "gray"}>
						{count === undefined
							? t("settings.models.unknown", "驻留状态未知")
							: count
								? t("settings.models.resident", "已驻留 · {count} 个会话", {
										count,
									})
								: t("settings.models.idle", "未驻留")}
					</Badge>
				</Flex>
				<ModelDetails model={model} />
				{editing ? (
					<form
						onSubmit={async (event) => {
							event.preventDefault();
							const data = new FormData(event.currentTarget);
							const nextName = String(data.get("name")).trim();
							const rawTags = String(data.get("tags"));
							const tags =
								rawTags === model.tags.join(", ")
									? undefined
									: rawTags.split(/[,，]/);
							if (!nextName) return;
							if (
								await run(() =>
									modelRuntime.updateModelMeta(modelId, {
										name: nextName,
										tags,
									}),
								)
							)
								setEditing(false);
						}}
					>
						<Flex direction="column" gap="2">
							<label>
								<Text size="2">{t("settings.models.name", "模型名称")}</Text>
								<TextField.Root
									name="name"
									required
									pattern=".*\S.*"
									defaultValue={name}
									disabled={busy}
								/>
							</label>
							<label>
								<Text size="2">
									{t("settings.models.tags", "用途标签（用逗号分隔）")}
								</Text>
								<TextField.Root
									name="tags"
									defaultValue={model.tags.join(", ")}
									disabled={busy}
								/>
							</label>
							<Flex gap="2">
								<Button disabled={busy} type="submit">
									{t("settings.models.save", "保存")}
								</Button>
								<Button
									disabled={busy}
									type="button"
									variant="soft"
									color="gray"
									onClick={() => setEditing(false)}
								>
									{t("common.cancel", "取消")}
								</Button>
							</Flex>
						</Flex>
					</form>
				) : (
					<Flex gap="2" wrap="wrap" mt="1">
						<Button
							size="1"
							variant="soft"
							disabled={busy}
							onClick={() => setEditing(true)}
						>
							{t("settings.models.edit", "编辑")}
						</Button>
						{model.importMode === "reference" && model.status !== "ready" && (
							<Button
								size="1"
								variant="soft"
								disabled={busy}
								onClick={() => run(() => modelRuntime.relinkModel(modelId))}
							>
								{t("settings.models.relink", "重新定位")}
							</Button>
						)}
						{count !== 0 && (
							<Button
								size="1"
								variant="soft"
								color="gray"
								disabled={busy}
								onClick={() => setConfirm("unload")}
							>
								{t("settings.models.unload", "卸载会话")}
							</Button>
						)}
						<Button
							size="1"
							variant="ghost"
							color="red"
							ml="auto"
							mr="1"
							disabled={busy}
							onClick={() => setConfirm("remove")}
						>
							{t("common.remove", "移除")}
						</Button>
					</Flex>
				)}
			</Flex>
			<AlertDialog.Root
				open={confirm !== null}
				onOpenChange={(open) => {
					if (!open) setConfirm(null);
				}}
			>
				<AlertDialog.Content
					maxWidth="420px"
					data-amll-protected
					style={{ overflowWrap: "anywhere" }}
				>
					<AlertDialog.Title>
						{removing
							? t("settings.models.confirmRemove", "移除“{name}”？", { name })
							: t("settings.models.confirmUnload", "卸载“{name}”的全部会话？", {
									name,
								})}
					</AlertDialog.Title>
					<AlertDialog.Description size="2">
						{removing
							? model.importMode === "managed"
								? t(
										"settings.models.removeCopy",
										"这会中断推理、移除记录并删除应用托管的模型副本。原文件会保留。",
									)
								: t(
										"settings.models.removeLink",
										"这会中断推理并移除记录，原文件不会被删除。",
									)
							: t(
									"settings.models.unloadHelp",
									"使用此模型的推理任务将被取消。模型记录和文件会保留。",
								)}
					</AlertDialog.Description>
					<Flex justify="end" gap="2" mt="4">
						<AlertDialog.Cancel>
							<Button variant="soft" color="gray">
								{t("common.cancel", "取消")}
							</Button>
						</AlertDialog.Cancel>
						<AlertDialog.Action>
							<Button
								color={removing ? "red" : "orange"}
								disabled={busy}
								onClick={() =>
									run(() =>
										removing
											? modelRuntime.removeModel(modelId)
											: modelRuntime.unloadModel(modelId),
									)
								}
							>
								{removing
									? t("common.remove", "移除")
									: t("settings.models.unload", "卸载会话")}
							</Button>
						</AlertDialog.Action>
					</Flex>
				</AlertDialog.Content>
			</AlertDialog.Root>
		</SettingsGroup>
	);
}

export function LocalModels() {
	const { t } = useTranslation();
	const [accelerated, setAccelerated] = useState(getModelAcceleration);
	const [copy, setCopy] = useState(false);
	const [models, setModels] = useState<ModelRecord[]>();
	const [counts, setCounts] = useState<Record<string, number>>();
	const [busy, setBusy] = useState(false);
	const [loading, setLoading] = useState(true);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		if (!loading) return;
		let active = true;
		void modelRuntime.listModels().then((result) => {
			if (!active) return;
			setFailed(!result.ok);
			if (result.ok) setModels(result.value);
			setLoading(false);
		});
		return () => {
			active = false;
		};
	}, [loading]);

	useEffect(() => {
		if (loading || busy) return;
		let active = true;
		let timer: ReturnType<typeof setTimeout>;
		async function readCounts() {
			const result = await modelRuntime.getResidentCounts();
			if (!active) return;
			setCounts(result.ok ? result.value : undefined);
			timer = setTimeout(readCounts, 3000);
		}
		void readCounts();
		return () => {
			active = false;
			clearTimeout(timer);
		};
	}, [busy, loading]);

	const run: Run = async (action) => {
		setBusy(true);
		try {
			const result = await action();
			if (!result.ok) {
				switch (result.error.code) {
					case "invalid-model":
						toast.error(
							t(
								"settings.models.invalidModel",
								"无法识别模型，请检查文件格式和目录内容。",
							),
						);
						break;
					case "invalid-input":
						toast.error(
							t(
								"settings.models.invalidInput",
								"请检查名称和标签。名称最多 128 个字符，最多 32 个标签，每个标签最多 64 个字符。",
							),
						);
						break;
					case "file-missing":
						toast.error(
							t(
								"settings.models.missingFile",
								"找不到模型文件，请检查文件位置。",
							),
						);
						break;
					case "cancelled":
						break;
					default:
						toast.error(
							t("settings.models.failed", "模型操作失败，请刷新后重试。"),
						);
				}
			}
			return result.ok;
		} finally {
			setBusy(false);
			setLoading(true);
		}
	};
	const pick = (kind: "file" | "directory") =>
		run(() =>
			modelRuntime.promptImport({
				kind,
				importMode: copy ? "managed" : "reference",
			}),
		);
	return (
		<Flex direction="column" gap="4">
			<SettingsGroup title={t("settings.models.title", "本地模型")}>
				<SettingsRow
					icon={<Gauge24Regular />}
					title={t("settings.models.acceleration", "硬件加速")}
					description={t(
						"settings.models.accelerationHelp",
						"关闭后，新建的本地推理会话仅使用 CPU。已有会话不受影响。",
					)}
					action={
						<Switch
							checked={accelerated}
							aria-label={t("settings.models.acceleration", "硬件加速")}
							onCheckedChange={(value) => {
								try {
									setModelAcceleration(value);
									setAccelerated(value);
								} catch {
									toast.error(
										t("settings.models.saveFailed", "无法保存硬件加速设置。"),
									);
								}
							}}
						/>
					}
				/>
			</SettingsGroup>
			<Flex direction="column" gap="2">
				<Flex gap="2" wrap="wrap" align="center">
					<Button disabled={busy || loading} onClick={() => pick("file")}>
						<DocumentAdd20Regular />
						{t("settings.models.importFile", "导入文件")}
					</Button>
					<Button
						variant="soft"
						disabled={busy || loading}
						onClick={() => pick("directory")}
					>
						<FolderAdd20Regular />
						{t("settings.models.importDirectory", "导入文件夹")}
					</Button>
					<IconButton
						ml="auto"
						disabled={busy}
						aria-label={t("settings.models.refresh", "刷新")}
						title={t("settings.models.refresh", "刷新")}
						variant="soft"
						color="gray"
						onClick={() => setLoading(true)}
					>
						<ArrowClockwise20Regular />
					</IconButton>
				</Flex>
				<Text as="label" size="2">
					<Flex as="span" align="center" gap="2">
						<Checkbox
							checked={copy}
							onCheckedChange={(checked) => setCopy(checked === true)}
							disabled={busy}
						/>
						{t("settings.models.copy", "复制到应用目录")}
					</Flex>
				</Text>
				<Text color="gray" size="1">
					{copy
						? t(
								"settings.models.copyHelp",
								"导入时会额外占用磁盘空间。移除模型时会删除托管副本。",
							)
						: t(
								"settings.models.linkHelp",
								"默认引用原文件。含分词器或外部权重的模型请导入整个文件夹。",
							)}
				</Text>
			</Flex>
			{busy && (
				<Flex role="status" gap="2" align="center">
					<Spinner />
					<Text size="2">{t("settings.models.busy", "正在处理模型…")}</Text>
				</Flex>
			)}
			{failed ? (
				<Text role="alert" color="red" size="2">
					{t("settings.models.failed", "模型操作失败，请刷新后重试。")}
				</Text>
			) : !models ? (
				<Text color="gray">
					{t("settings.models.loading", "正在读取模型…")}
				</Text>
			) : (
				models.length === 0 && (
					<Text color="gray" align="center" my="5" size="2">
						{t(
							"settings.models.empty",
							"尚未导入模型。支持 ONNX 和 GGUF 格式。",
						)}
					</Text>
				)
			)}
			{models?.map((model) => (
				<ModelItem
					key={model.modelId}
					model={model}
					count={counts ? (counts[model.modelId] ?? 0) : undefined}
					busy={busy || loading}
					run={run}
				/>
			))}
		</Flex>
	);
}
