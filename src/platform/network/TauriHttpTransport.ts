import { invoke } from "@tauri-apps/api/core";

interface TauriHttpResponse {
	status: number;
	status_text: string;
	headers: Record<string, string>;
	body: number[];
}

export const tauriFetch: typeof fetch = async (input, init = {}) => {
	const request = new Request(input, init);
	const response = await invoke<TauriHttpResponse>("http_request", {
		request: {
			url: request.url,
			method: request.method,
			headers: Object.fromEntries(request.headers),
			body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.text(),
		},
	});
	return new Response(new Uint8Array(response.body), {
		status: response.status,
		statusText: response.status_text,
		headers: response.headers,
	});
};
