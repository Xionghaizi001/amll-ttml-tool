export interface HostOpenedFile {
	/** 原始文件名（含扩展名）。 */
	name: string;
	/** 读取完整文本内容。 */
	text(): Promise<string>;
	/** 读取指定字节范围，最多 4 MiB。到达 EOF 时返回短块或空块。 */
	readChunk?(offset: number, length: number): Promise<ArrayBuffer>;
	/** 底层 File 对象，供音频等需要完整文件的消费方使用。 */
	asFile?: () => Promise<File>;
	/** 在用户操作中请求写入权限。 */
	requestWrite?(): Promise<void>;
	/** 替换完整文件，写入失败时保留原文件。字符串以 UTF-8 写入。 */
	write?(data: string | ArrayBuffer): Promise<void>;
	/** 释放当前页面的文件访问。 */
	close?(): Promise<void>;
}

export const MAX_FILE_CHUNK_BYTES = 4 * 1024 * 1024;

export interface FilePickerOptions {
	/**
	 * 接受的扩展名（小写、不含点）或 MIME 模式（如 "audio/*"）。
	 * 为空表示接受任意文件。
	 */
	accept?: readonly string[];
	/** 筛选指定后缀，小写且不含前导点。省略时允许所有文件。 */
	extensions?: readonly string[];
	/** true 要求可写文件，false 仅授予读取能力。 */
	writable?: boolean;
}

export interface FilePickerPort {
	/** 打开系统文件选择器，用户取消时返回 null。 */
	pickFile(options?: FilePickerOptions): Promise<HostOpenedFile | null>;
}

export interface SaveTextFileInput {
	fileName: string;
	content: string;
	/** 缺省 text/plain。 */
	mimeType?: string;
}

export interface TextFileSaverPort {
	saveTextFile(input: SaveTextFileInput): Promise<void>;
	/** 选择当前会话的保存目标，用户取消时返回 null。 */
	pickSaveFile?(
		input: Omit<SaveTextFileInput, "content">,
	): Promise<HostOpenedFile | null>;
}
