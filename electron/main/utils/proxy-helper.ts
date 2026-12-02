import { fetch as undiciFetch, ProxyAgent } from "undici";
import { createLogger } from "@shared/logger";
import { generalSettingsStorage } from "../services/storage-service/general-settings-storage";
import { redactString, redactValue } from "./redact";

const logger = createLogger("utils");

let cachedProxyAgent: ProxyAgent | null = null;
let cachedProxyUrl: string | null = null;

interface ProxyConfig {
	enabled?: boolean;
	host?: string;
	port?: number | string;
}

function resolveProxyUrl(settings: ProxyConfig): string | null {
	if (!settings.enabled || !settings.host || settings.port === undefined) {
		return null;
	}

	const port = Number(settings.port);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		logger.warn("[Proxy] Ignoring invalid proxy port:", settings.port);
		return null;
	}

	const host = settings.host.trim();
	if (!host) {
		logger.warn("[Proxy] Ignoring empty proxy host");
		return null;
	}

	try {
		const url = new URL(`http://${host}:${port}`);
		return url.origin;
	} catch {
		logger.warn("[Proxy] Ignoring invalid proxy host:", redactString(host));
		return null;
	}
}

/**
 * Get the ProxyAgent instance for the current proxy settings.
 * Returns undefined if proxy is disabled, not configured, or invalid.
 * Caches the ProxyAgent instance to avoid creating multiple instances.
 */
export async function getProxyAgent(): Promise<ProxyAgent | undefined> {
	let proxySettings: ProxyConfig;
	try {
		proxySettings = await generalSettingsStorage.getProxySettings();
	} catch (error) {
		logger.error("[Proxy] Failed to read proxy settings:", redactValue(error));
		return undefined;
	}

	const proxyUrl = resolveProxyUrl(proxySettings);
	if (!proxyUrl) {
		return undefined;
	}

	if (cachedProxyAgent && cachedProxyUrl === proxyUrl) {
		return cachedProxyAgent;
	}

	try {
		// Create new ProxyAgent with HTTP/2 disabled for better proxy compatibility
		logger.info("[Proxy] Creating ProxyAgent for:", proxyUrl);
		const agent = new ProxyAgent({
			uri: proxyUrl,
			allowH2: false,
		});
		cachedProxyUrl = proxyUrl;
		cachedProxyAgent = agent;
		return agent;
	} catch (error) {
		logger.error("[Proxy] Failed to create ProxyAgent, falling back to direct fetch:", error);
		cachedProxyAgent = null;
		cachedProxyUrl = null;
		return undefined;
	}
}

/**
 * Clear the cached ProxyAgent instance.
 * Should be called when proxy settings are changed.
 */
export function clearProxyAgentCache(): void {
	logger.info("[Proxy] Clearing ProxyAgent cache");
	cachedProxyAgent = null;
	cachedProxyUrl = null;
}

function isLocalhost(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

function toUrlString(url: RequestInfo | URL): string {
	if (url instanceof Request) {
		return url.url;
	}
	if (url instanceof URL) {
		return url.href;
	}
	return url;
}

function toFetchInit(input: RequestInfo | URL, init?: RequestInit): RequestInit | undefined {
	if (!(input instanceof Request)) {
		return init;
	}
	return {
		method: input.method,
		headers: input.headers,
		body: input.body,
		...init,
	};
}

/**
 * Create a fetch function that uses the proxy if configured.
 * Invalid proxy settings degrade to direct fetch; requests still respect the
 * caller's AbortSignal and are never logged with credential-bearing query keys.
 */
export async function createProxyFetch(): Promise<typeof fetch> {
	let settings: ProxyConfig;
	try {
		settings = await generalSettingsStorage.getProxySettings();
	} catch (error) {
		logger.error(
			"[Proxy] Failed to read proxy settings, using direct fetch:",
			redactValue(error),
		);
		return fetch;
	}

	if (!settings.enabled || !settings.host || settings.port === undefined) {
		logger.debug("[Proxy] Proxy disabled, using standard fetch");
		return fetch;
	}

	return (async (url: RequestInfo | URL, init?: RequestInit) => {
		const urlString = toUrlString(url);
		const parsedUrl = new URL(urlString);
		const safeUrl = redactString(parsedUrl.href);
		const fetchInit = toFetchInit(url, init);

		if (isLocalhost(parsedUrl.hostname)) {
			logger.debug("[Proxy] Bypassing proxy for localhost request:", safeUrl);
			return fetch(url, init);
		}

		const proxyAgent = await getProxyAgent();
		if (!proxyAgent) {
			logger.warn("[Proxy] Proxy unavailable, falling back to direct fetch:", safeUrl);
			return fetch(url, init);
		}

		logger.debug("[Proxy] Using proxy for:", safeUrl);
		try {
			const response = (await undiciFetch(
				urlString as unknown as Parameters<typeof undiciFetch>[0],
				{
					...fetchInit,
					dispatcher: proxyAgent,
				} as Parameters<typeof undiciFetch>[1],
			)) as unknown as Response;
			logger.debug("[Proxy] Proxied fetch success:", safeUrl, response.status);
			return response;
		} catch (error) {
			logger.error("[Proxy] Proxied fetch failed:", safeUrl, redactValue(error));
			throw error;
		}
	}) as typeof fetch;
}
