import type {
	HostResult,
	HttpBinaryResponseV0,
	HttpRequestV0,
	HttpResponseV0,
	ParseIssue,
} from "@amll-ttml-tool/plugin-api";
import {
	HTTP_DOWNLOAD_MAX_BYTES_V0,
	parseHttpRequest,
} from "@amll-ttml-tool/plugin-api";
import {
	createNetworkService,
	NetworkError,
	type NetworkResponse,
	type NetworkServicePorts,
} from "$/platform/network/NetworkService";

export interface PluginNetworkPort {
	request(
		request: HttpRequestV0,
		meta: {
			pluginId: string;
			signal?: AbortSignal;
			authorization?: { value: string; domains: readonly string[] };
		},
	): Promise<HostResult<HttpResponseV0>>;
	/** Binary GET; same policy as `request`, larger body budget, progress callback. */
	download(
		request: HttpRequestV0,
		meta: {
			pluginId: string;
			signal?: AbortSignal;
			onProgress?(receivedBytes: number, totalBytes: number | undefined): void;
		},
	): Promise<HostResult<HttpBinaryResponseV0>>;
	isOffline(): boolean;
}

export const createPluginNetworkPort = (
	ports: NetworkServicePorts & {
		log?(pluginId: string, message: string): void;
	},
): PluginNetworkPort => {
	const network = createNetworkService(ports);
	const send = async <T>(
		input: HttpRequestV0,
		{
			pluginId,
			signal,
			binary,
			onProgress,
			authorization,
		}: {
			pluginId: string;
			signal?: AbortSignal;
			binary: boolean;
			onProgress?(receivedBytes: number, totalBytes: number | undefined): void;
			authorization?: { value: string; domains: readonly string[] };
		},
		toBody: (bytes: Uint8Array) => T,
	): Promise<HostResult<Omit<HttpResponseV0, "body"> & { body: T }>> => {
		const parsed = parseHttpRequest(input);
		const issues: ParseIssue[] = parsed.ok ? [] : [...parsed.issues];
		if (
			parsed.ok &&
			binary &&
			((parsed.value.method ?? "GET") !== "GET" ||
				parsed.value.body !== undefined)
		)
			issues.push({
				path: "/method",
				message: "download is a GET without body",
			});
		if (!parsed.ok || issues.length > 0)
			return {
				ok: false,
				error: {
					code: "invalid-params",
					message: issues
						.map((issue) => `${issue.path || "/"}: ${issue.message}`)
						.join("; "),
				},
			};
		try {
			const { url, method, headers, body, timeoutMs } = parsed.value;
			if (authorization) {
				const target = new URL(url);
				if (target.protocol !== "https:" || target.port ||
					!authorization.domains.some((domain) => domain.toLowerCase() === target.hostname)) {
					return {
						ok: false,
						error: { code: "permission-denied", message: "authorization requires a declared HTTPS hostname" },
					};
				}
				const value = authorization.value;
				if (typeof value !== "string" || !/^[\x21-\x7e][\x20-\x7e]{0,4095}$/.test(value)) {
					return {
						ok: false,
						error: { code: "invalid-params", message: "invalid authorization value" },
					};
				}
			}
			const response: NetworkResponse = await network.request({
				url,
				method,
				headers: authorization ? { ...headers, Authorization: authorization.value } : headers,
				body,
				timeoutMs,
				signal,
				...(binary
					? {
							maxResponseBytes: HTTP_DOWNLOAD_MAX_BYTES_V0,
							onProgress: (received, total) => {
								// A throwing plugin callback must not abort the transfer.
								try {
									onProgress?.(received, total);
								} catch {}
							},
						}
					: {}),
			});
			return {
				ok: true,
				value: {
					ok: response.ok,
					status: response.status,
					statusText: response.statusText,
					headers: Object.fromEntries(response.headers),
					body: toBody(response.body),
				},
			};
		} catch (error) {
			const code =
				error instanceof NetworkError && error.code === "payload-too-large"
					? "payload-too-large"
					: "network-unavailable";
			// Log only a stable reason, never URLs, credentials or transport error text.
			ports.log?.(pluginId, error instanceof NetworkError ? error.code : code);
			return {
				ok: false,
				error: {
					code,
					message: signal?.aborted
						? "plugin unloaded"
						: error instanceof NetworkError
							? error.message
							: "network unavailable",
				},
			};
		}
	};
	return {
		isOffline: () => network.isOffline(),
		request: (input, meta) =>
			send(input, { ...meta, binary: false }, (bytes) =>
				new TextDecoder().decode(bytes),
			),
		download: (input, { onProgress, ...meta }) =>
			send(
				input,
				{ ...meta, binary: true, onProgress },
				(bytes) =>
					bytes.buffer.slice(
						bytes.byteOffset,
						bytes.byteOffset + bytes.byteLength,
					) as ArrayBuffer,
			),
	};
};
