/** Domains covered by the web deployment's reverse proxy/CORS configuration. */
export const PROJECT_PROXY_DOMAINS = (import.meta.env.VITE_NETWORK_PROXY_DOMAINS ?? "")
	.split(",")
	.map((domain: string) => domain.trim().toLowerCase())
	.filter(Boolean);
