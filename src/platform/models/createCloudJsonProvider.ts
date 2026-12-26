import type { JsonValue } from "@amll-ttml-tool/plugin-api";
import type {
	CloudJsonProvider,
	JsonInferenceRequest,
} from "$/kernel/platform/models";
import {
	NetworkError,
	type NetworkResponse,
	type NetworkService,
} from "../network/NetworkService";

/** One host-configured POST, no streaming, retries or document access. */
export function createCloudJsonProvider(
	network: Pick<NetworkService, "request">,
	connection: {
		readonly url: string;
		readonly headers?: () => HeadersInit;
		readonly buildBody: (
			modelId: string,
			request: JsonInferenceRequest,
		) => JsonValue;
	},
): CloudJsonProvider {
	return async (modelId, request, options) => {
		let response: NetworkResponse;
		try {
			const headers = new Headers(connection.headers?.());
			headers.set("Content-Type", "application/json");
			headers.set("Accept", "application/json");
			response = await network.request({
				url: connection.url,
				method: "POST",
				headers,
				body: JSON.stringify(connection.buildBody(modelId, request)),
				signal: options?.signal,
				timeoutMs: options?.timeoutMs,
			});
		} catch (error) {
			if (
				error instanceof NetworkError &&
				(error.code === "cancelled" ||
					error.code === "timeout" ||
					error.code === "payload-too-large")
			)
				return {
					ok: false,
					error: { code: error.code, message: error.message },
				};
			return {
				ok: false,
				error: { code: "network", message: "Cloud request failed" },
			};
		}
		const { status, body } = response;
		if (!response.ok) {
			const code =
				status === 401
					? "authentication-failed"
					: status === 403
						? "permission-denied"
						: status === 429
							? "rate-limited"
							: status >= 500
								? "service-unavailable"
								: "inference-failed";
			return {
				ok: false,
				error: { code, message: `Cloud request failed (HTTP ${status})` },
			};
		}
		try {
			return {
				ok: true,
				value: JSON.parse(
					new TextDecoder("utf-8", { fatal: true }).decode(body),
				),
			};
		} catch {
			return {
				ok: false,
				error: { code: "invalid-response", message: "Invalid cloud JSON" },
			};
		}
	};
}
