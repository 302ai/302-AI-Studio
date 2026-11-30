import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const providerState = vi.hoisted(() => ({
	current: [] as Array<{ apiType: string; baseUrl: string }>,
}));

vi.mock("$lib/stores/provider-state.svelte.js", () => ({
	persistedProviderState: providerState,
}));

vi.mock("@shared/logger", () => ({
	createLogger: () => ({
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		fatal: vi.fn(),
	}),
}));

import { buildMcpServerUrl, fetch302McpServers } from "./302-mcp-servers";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
});

beforeEach(() => {
	providerState.current = [];
});

describe("fetch302McpServers", () => {
	it("filters servers without a proxyId and normalizes tools", async () => {
		const fetchMock = vi.fn(async () =>
			jsonResponse({
				code: 0,
				msg: "",
				data: {
					data: [
						{
							name: "server-a",
							settings: { proxyId: "proxy-1", displayTools: ["read", 1] },
						},
						{ name: "no-proxy", settings: {} },
					],
				},
			}),
		);
		vi.stubGlobal("fetch", fetchMock);

		const servers = await fetch302McpServers("Bearer token");

		expect(servers).toEqual([{ name: "server-a", proxyId: "proxy-1", displayTools: ["read"] }]);
		const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(init.headers).toMatchObject({ authorization: "Bearer token" });
	});

	it("returns [] for API-level errors and malformed payloads", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ code: 1001, msg: "bad", data: null })),
		);
		await expect(fetch302McpServers("token")).resolves.toEqual([]);

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ code: 0, data: { data: "bad" } })),
		);
		await expect(fetch302McpServers("token")).resolves.toEqual([]);
	});

	it("returns [] for transport errors and propagates aborts", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ error: "offline" }, 503)),
		);
		await expect(fetch302McpServers("token")).resolves.toEqual([]);

		const controller = new AbortController();
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async (_url: RequestInfo | URL, init?: RequestInit) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () =>
							reject(new DOMException("Aborted", "AbortError")),
						);
					}),
			),
		);
		const promise = fetch302McpServers("token", controller.signal);
		controller.abort();
		await expect(promise).rejects.toHaveProperty("name", "AbortError");
	});
});

describe("buildMcpServerUrl", () => {
	it("uses the configured 302.AI origin", () => {
		providerState.current = [{ apiType: "302ai", baseUrl: "https://api.302ai.cn/v1" }];

		expect(buildMcpServerUrl("proxy-1")).toBe("https://api.302ai.cn/custom-mcp/mcp/proxy-1");
	});

	it("falls back to the default 302.AI base URL", () => {
		expect(buildMcpServerUrl("proxy-2")).toBe("https://api.302ai.com/custom-mcp/mcp/proxy-2");
	});
});
