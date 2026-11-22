import { invoke, isTauri } from "@tauri-apps/api/core";

interface TauriHttpResponse {
	status: number;
	status_text: string;
	headers: Record<string, string>;
	body: number[];
}

interface HttpRequestLimits {
	timeoutMs: number;
	maxResponseBytes: number;
}

export const tauriFetch = async (
	input: RequestInfo | URL,
	init: RequestInit = {},
	limits?: HttpRequestLimits,
): Promise<Response> => {
	const request = new Request(input, init);
	request.signal.throwIfAborted();
	const body =
		request.method === "GET" || request.method === "HEAD"
			? undefined
			: await request.text();
	request.signal.throwIfAborted();
	let abort: () => void = () => {};
	const aborted = new Promise<never>((_, reject) => {
		abort = () => reject(request.signal.reason);
		request.signal.addEventListener("abort", abort, { once: true });
	});
	try {
		// shortcut: abort only stops the caller; add a cancellation command if native work must stop immediately.
		const response = await Promise.race([
			invoke<TauriHttpResponse>("http_request", {
				request: {
					url: request.url,
					method: request.method,
					headers: Object.fromEntries(request.headers),
					body,
					timeout_ms: limits?.timeoutMs,
					max_response_bytes: limits?.maxResponseBytes,
				},
			}),
			aborted,
		]);
		if (
			request.redirect === "error" &&
			[301, 302, 303, 307, 308].includes(response.status)
		)
			throw new TypeError("Redirects are not allowed");
		return new Response(
			request.method === "HEAD" || [204, 205, 304].includes(response.status)
				? null
				: new Uint8Array(response.body),
			{
				status: response.status,
				statusText: response.status_text,
				headers: response.headers,
			},
		);
	} finally {
		request.signal.removeEventListener("abort", abort);
	}
};

/** Remote desktop requests bypass WebView CORS; bundled resources stay in the WebView. */
export const platformFetch = (
	input: RequestInfo | URL,
	init?: RequestInit,
	limits?: HttpRequestLimits,
): Promise<Response> => {
	const url = input instanceof Request ? input.url : String(input);
	return isTauri() &&
		/^https?:\/\//i.test(url) &&
		new URL(url).origin !== globalThis.location?.origin
		? tauriFetch(input, init, limits)
		: globalThis.fetch(input, init);
};
