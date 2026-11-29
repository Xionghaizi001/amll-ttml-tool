export const FILE_EXTENSION_PATTERN =
	/^(?:\*\.\*|\.?[A-Za-z0-9][A-Za-z0-9+]{0,14})$/;
export const MAX_FILE_EXTENSIONS = 64;
export const FILE_EXTENSION_WILDCARD_WARNING =
	"不建议允许访问所有类型的文件。\n这可能会对用户的设备造成风险，或者使你的插件无法按预期工作";

/** Validates a declared list and copies it as lowercase suffixes without leading dots. */
export function normalizeFileExtensions(input: unknown): string[] {
	if (
		!Array.isArray(input) ||
		input.length === 0 ||
		input.length > MAX_FILE_EXTENSIONS
	) {
		throw new TypeError(`Expected 1 to ${MAX_FILE_EXTENSIONS} file extensions`);
	}
	const extensions = new Set<string>();
	for (const extension of input) {
		if (
			typeof extension !== "string" ||
			!FILE_EXTENSION_PATTERN.test(extension)
		) {
			throw new TypeError("Invalid file extension");
		}
		extensions.add(extension.replace(/^\./, "").toLowerCase());
	}
	return [...extensions];
}
