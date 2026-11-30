import { API_BASE_URL } from "$lib/constants/api";
import { persistedProviderState } from "$lib/stores/provider-state.svelte.js";
import { createLogger } from "@shared/logger";
import { DEFAULT_302AI_BASE_URL, get302AIBaseUrlWithoutV1 } from "@shared/utils/302ai-base-url";
import { fetchJson, isAbortError } from "./request";

const logger = createLogger("apis");

const MCP_SERVERS_TIMEOUT_MS = 30_000;

/**
 * MCP Server info from 302.AI API
 */
export interface Mcp302Server {
	name: string;
	proxyId: string;
	displayTools: string[];
}

/**
 * Fetch MCP servers from 302.AI API
 * @param token - User's Basic authorization token
 * @param signal - Optional abort signal
 * @returns Array of MCP server info with proxyId
 */
export async function fetch302McpServers(
	token: string,
	signal?: AbortSignal,
): Promise<Mcp302Server[]> {
	try {
		const url = new URL(`${API_BASE_URL}/gpt/api/tokens`);
		url.searchParams.set("type", "mcp");
		url.searchParams.set("page", "1");
		url.searchParams.set("page_size", "100");

		const data = await fetchJson<unknown>(
			url.toString(),
			{
				method: "GET",
				headers: {
					accept: "application/json",
					authorization: token,
					isgpt: "1",
					lang: "zh-CN",
					tz: "Asia/Shanghai",
					origin: "https://302.ai",
					referer: "https://302.ai/",
				},
				signal,
			},
			{ signal, timeoutMs: MCP_SERVERS_TIMEOUT_MS },
		);

		if (!data || typeof data !== "object") {
			return [];
		}

		const response = data as { code?: unknown; msg?: unknown; data?: unknown };
		if (response.code !== 0) {
			logger.error(`[302 MCP] API returned error: ${String(response.msg ?? "unknown")}`);
			return [];
		}

		const container = response.data;
		const items =
			container && typeof container === "object"
				? (container as { data?: unknown }).data
				: undefined;
		if (!Array.isArray(items)) {
			return [];
		}

		const servers: Mcp302Server[] = [];
		for (const item of items) {
			if (!item || typeof item !== "object") {
				continue;
			}

			const record = item as {
				name?: unknown;
				settings?: { proxyId?: unknown; displayTools?: unknown };
			};
			const proxyId = record.settings?.proxyId;
			if (typeof proxyId !== "string" || proxyId.length === 0) {
				continue;
			}

			const displayTools = Array.isArray(record.settings?.displayTools)
				? record.settings.displayTools.filter(
						(tool): tool is string => typeof tool === "string",
					)
				: [];

			servers.push({
				name: typeof record.name === "string" ? record.name : proxyId,
				proxyId,
				displayTools,
			});
		}

		logger.info(`[302 MCP] Fetched ${servers.length} MCP servers from 302.AI`);
		return servers;
	} catch (error) {
		if (signal?.aborted || isAbortError(error)) {
			throw error;
		}
		logger.error("[302 MCP] Failed to fetch MCP servers:", error);
		return [];
	}
}

/**
 * Build the MCP server URL from proxyId
 * @param proxyId - The proxy ID from 302.AI
 * @returns The full MCP server URL
 */
export function buildMcpServerUrl(proxyId: string): string {
	const provider = persistedProviderState.current.find((p) => p.apiType === "302ai");
	const baseUrl = get302AIBaseUrlWithoutV1(provider?.baseUrl || DEFAULT_302AI_BASE_URL);
	return `${baseUrl}/custom-mcp/mcp/${proxyId}`;
}
