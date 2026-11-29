import type {
	FormFieldV0,
	FormResultV0,
	FormValueV0,
	LocalizedText,
} from "@amll-ttml-tool/plugin-api";
import {
	Button,
	Checkbox,
	Dialog,
	Flex,
	RadioGroup,
	Select,
	Text,
	TextArea,
	TextField,
} from "@radix-ui/themes";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { declarativeFormService } from "./declarative-form-service";
import {
	collectFormDefaultValues,
	isFormValid,
	matchesFormCondition,
	sanitizeFormValues,
} from "./form-model";

const localize = (text: LocalizedText, locale: string): string => {
	if (typeof text === "string") return text;
	return text[locale] ?? text[locale.split("-")[0]] ?? text.default;
};

export const formWidths = {
	small: "450px",
	medium: "560px",
	large: "720px",
} as const;
export const DeclarativeFormHost = () => {
	const { i18n, t } = useTranslation();
	const request = useSyncExternalStore(
		declarativeFormService.subscribe,
		declarativeFormService.getSnapshot,
		() => null,
	);
	const [values, setValues] = useState<Record<string, FormValueV0>>({});

	useEffect(() => {
		setValues(request ? collectFormDefaultValues(request.schema.fields) : {});
	}, [request]);

	if (!request) return null;
	const { schema, fullScreen } = request;
	const setValue = (key: string, value: FormValueV0) =>
		setValues((current) => ({ ...current, [key]: value }));
	const renderFields = (fields: readonly FormFieldV0[]) =>
		fields.map((field, fieldIndex) => {
			if (!matchesFormCondition(field.visibleWhen, values)) return null;
			if (field.kind === "group") {
				return (
					<Flex
						key={field.id}
						data-part="form-group"
						direction="column"
						gap="1"
					>
						{field.label && (
							<Flex align="center" gap="1">
								{field.label && (
									<Text size="2" weight="bold">
										{localize(field.label, i18n.language)}
									</Text>
								)}
							</Flex>
						)}
						<Flex direction="column" gap="2">
							{renderFields(field.fields)}
						</Flex>
					</Flex>
				);
			}
			if (field.kind === "note") {
				// The schema is immutable for the lifetime of a form request, so
				// positional note keys are stable.
				const noteKey = `note-${fieldIndex}`;
				return (
					<Flex key={noteKey} data-part="form-note" align="center" gap="1">
						<Text
							size="2"
							color={field.tone === "default" ? undefined : "gray"}
						>
							{localize(field.text, i18n.language)}
						</Text>
					</Flex>
				);
			}
			const label = localize(field.label, i18n.language);
			const value = values[field.key];
			const controlSize = field.controlSize === "small" ? "1" : "2";
			return (
				<Flex key={field.key} direction="column" gap="1" data-part="form-field">
					{field.labelPlacement !== "hidden" && (
						<Flex align="center" gap="1">
							<Text size="2" weight="bold">
								{label}
							</Text>
						</Flex>
					)}
					{field.kind === "text" && field.multiline && (
						<TextArea
							aria-label={label}
							size={controlSize}
							value={String(value ?? "")}
							placeholder={field.placeholder}
							maxLength={field.maxLength}
							required={field.required}
							onChange={(event) => setValue(field.key, event.target.value)}
						/>
					)}
					{field.kind === "text" && !field.multiline && (
						<TextField.Root
							aria-label={label}
							size={controlSize}
							value={String(value ?? "")}
							placeholder={field.placeholder}
							maxLength={field.maxLength}
							required={field.required}
							onChange={(event) => setValue(field.key, event.target.value)}
						/>
					)}
					{field.kind === "number" && (
						<TextField.Root
							aria-label={label}
							size={controlSize}
							type="number"
							min={field.min}
							max={field.max}
							step={field.step}
							required={field.required}
							value={String(value ?? 0)}
							onChange={(event) =>
								setValue(field.key, Number(event.target.value))
							}
						/>
					)}
					{field.kind === "boolean" && (
						<Checkbox
							aria-label={label}
							checked={Boolean(value)}
							onCheckedChange={(checked) =>
								setValue(field.key, checked === true)
							}
						/>
					)}
					{field.kind === "select" && (
						<Select.Root
							value={String(value ?? "")}
							onValueChange={(next) => setValue(field.key, next)}
						>
							<Select.Trigger aria-label={label} />
							<Select.Content>
								{field.options.map((option) => (
									<Select.Item
										key={option.value}
										value={option.value}
										disabled={option.disabled}
									>
										<Flex align="center" gap="1">
											{localize(option.label, i18n.language)}
										</Flex>
									</Select.Item>
								))}
							</Select.Content>
						</Select.Root>
					)}
					{field.kind === "radio" && (
						<RadioGroup.Root
							aria-label={label}
							value={String(value ?? "")}
							onValueChange={(next) => setValue(field.key, next)}
							style={
								field.orientation === "horizontal"
									? { flexDirection: "row", gap: "16px" }
									: undefined
							}
						>
							{field.options.map((option) => (
								<RadioGroup.Item
									key={option.value}
									value={option.value}
									disabled={option.disabled}
								>
									<Flex align="center" gap="1">
										{localize(option.label, i18n.language)}
									</Flex>
								</RadioGroup.Item>
							))}
						</RadioGroup.Root>
					)}
				</Flex>
			);
		});

	// Custom footer actions take over the whole footer; the legacy pair keeps
	// resolving without an `action` id so existing callers see the same result.
	const footerActions = schema.actions?.map((action) => ({
		id: action.id as string | undefined,
		role: action.role ?? ("submit" as const),
		tone: action.tone ?? (action.role === "cancel" ? "neutral" : "primary"),
		label: localize(action.label, i18n.language),
	})) ?? [
		{
			id: undefined,
			role: "cancel" as const,
			tone: "neutral" as const,
			label: schema.cancelLabel
				? localize(schema.cancelLabel, i18n.language)
				: t("common.cancel", "取消"),
		},
		{
			id: undefined,
			role: "submit" as const,
			tone: "primary" as const,
			label: schema.submitLabel
				? localize(schema.submitLabel, i18n.language)
				: t("common.apply", "应用"),
		},
	];
	return (
		<Dialog.Root
			open
			onOpenChange={(open) => {
				if (!open) declarativeFormService.cancel(request.id);
			}}
		>
			<Dialog.Content
				data-amll-modal-size={schema.size ?? "medium"}
				data-amll-protected={fullScreen || undefined}
				data-slot="plugin-form"
				maxWidth={fullScreen ? "none" : formWidths[schema.size ?? "medium"]}
				style={
					fullScreen
						? {
								position: "fixed",
								inset: 0,
								height: "100%",
								borderRadius: 0,
								display: "grid",
								alignContent: "safe center",
								justifyItems: "center",
								textAlign: "center",
							}
						: undefined
				}
			>
				<Dialog.Title>
					<Flex align="center" gap="2">
						{localize(schema.title, i18n.language)}
					</Flex>
				</Dialog.Title>
				{schema.description && (
					<Dialog.Description
						style={
							fullScreen
								? { whiteSpace: "pre-line", maxWidth: "36rem" }
								: undefined
						}
					>
						{localize(schema.description, i18n.language)}
					</Dialog.Description>
				)}
				<Flex direction="column" gap="4" mt="4">
					{renderFields(schema.fields)}
				</Flex>
				<Flex gap="3" mt="5" justify="end" data-part="form-footer">
					{footerActions.map((action, actionIndex) => (
						<Button
							key={action.id ?? `${action.role}-${actionIndex}`}
							variant={action.tone === "neutral" ? "soft" : "solid"}
							color={
								action.tone === "neutral"
									? "gray"
									: action.tone === "danger"
										? "red"
										: undefined
							}
							disabled={
								action.role === "submit" && !isFormValid(schema.fields, values)
							}
							onClick={() => {
								const result: FormResultV0 =
									action.role === "submit"
										? {
												submitted: true,
												...(action.id !== undefined && { action: action.id }),
												values: sanitizeFormValues(schema.fields, values),
											}
										: {
												submitted: false,
												...(action.id !== undefined && { action: action.id }),
											};
								declarativeFormService.complete(request.id, result);
							}}
						>
							{action.label}
						</Button>
					))}
				</Flex>
			</Dialog.Content>
		</Dialog.Root>
	);
};
