import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@shared/storage/mcp";

const mocks = vi.hoisted(() => ({
	createMCPClient: vi.fn(),
	stdioOptions: [] as unknown[],
	logs: [] as Array<{ level: string; message: string; args: unknown[] }>,
}));

vi.mock("@ai-sdk/mcp", () => ({
	experimental_createMCPClient: mocks.createMCPClient,
}));

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	StdioClientTransport: class {
		close = vi.fn(async () => undefined);

		constructor(options: unknown) {
			mocks.stdioOptions.push(options);
		}
	},
}));

vi.mock("@shared/logger", () => ({
	createLogger: () => ({
		debug: (message: string, ...args: unknown[]) =>
			mocks.logs.push({ level: "debug", message, args }),
		info: (message: string, ...args: unknown[]) =>
			mocks.logs.push({ level: "info", message, args }),
		warn: (message: string, ...args: unknown[]) =>
			mocks.logs.push({ level: "warn", message, args }),
		error: (message: string, ...args: unknown[]) =>
			mocks.logs.push({ level: "error", message, args }),
		fatal: (message: string, ...args: unknown[]) =>
			mocks.logs.push({ level: "fatal", message, args }),
	}),
}));

import { McpService } from "./index";

function server(overrides: Partial<McpServer> = {}): McpServer {
	return {
		id: "server-1",
		name: "Server 1",
		type: "stdio",
		command: "node echo-token-123",
		enabled: true,
		order: 0,
		url: null,
		advancedSettings: undefined,
		...overrides,
	} as McpServer;
}

const invokeEvent = {} as Parameters<McpService["getToolsFromServer"]>[0];

beforeEach(() => {
	mocks.createMCPClient.mockReset();
	mocks.stdioOptions.length = 0;
	mocks.logs.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
});

describe("McpService", () => {
	it("creates a stdio client and serializes tool schemas", async () => {
		const close = vi.fn(async () => undefined);
		mocks.createMCPClient.mockResolvedValue({
			close,
			tools: vi.fn(async () => ({
				read: {
					description: "read things",
					inputSchema: { jsonSchema: { type: "object" } },
				},
			})),
		});
		const service = new McpService();

		const result = await service.getToolsFromServer(invokeEvent, server());

		expect(result.isOk).toBe(true);
		expect(result.tools).toEqual([
			{ name: "read", description: "read things", inputSchema: { type: "object" } },
		]);
		expect(mocks.stdioOptions[0]).toMatchObject({
			command: "node",
			args: ["echo-token-123"],
		});
	});

	it("redacts command arguments in logs", async () => {
		mocks.createMCPClient.mockResolvedValue({
			close: vi.fn(),
			tools: vi.fn(async () => ({})),
		});
		const service = new McpService();

		await service.createClient(server({ command: "node --token sk-super-secret-123" }));

		const serialized = JSON.stringify(mocks.logs);
		expect(serialized).not.toContain("sk-super-secret-123");
		expect(serialized).toContain("args");
	});

	it("returns a failure and closes the stream when tool discovery times out", async () => {
		vi.useFakeTimers();
		const close = vi.fn(async () => undefined);
		mocks.createMCPClient.mockResolvedValue({
			close,
			tools: vi.fn(() => new Promise(() => undefined)),
		});
		const service = new McpService();

		const promise = service.getToolsFromServer(invokeEvent, server());
		await vi.advanceTimersByTimeAsync(30_000);

		await expect(promise).resolves.toMatchObject({ isOk: false });
		expect(close).toHaveBeenCalled();
	});

	it("isolates per-server failures when loading tools by id", async () => {
		mocks.createMCPClient
			.mockResolvedValueOnce({
				close: vi.fn(),
				tools: vi.fn(async () => ({ search: { description: "search" } })),
			})
			.mockRejectedValueOnce(new Error("connection refused"));

		const service = new McpService();
		const tools = await service.getToolsFromServerIds(
			["server-1", "server-2", "missing"],
			[
				server({ id: "server-1" }),
				server({ id: "server-2", name: "Broken" }),
				server({ id: "disabled", name: "Disabled", enabled: false }),
			],
		);

		expect(Object.keys(tools)).toEqual(["search__server-1"]);
	});

	it("returns null when client creation fails", async () => {
		mocks.createMCPClient.mockRejectedValue(new Error("spawn failed"));
		const service = new McpService();

		await expect(service.createClient(server())).resolves.toBeNull();
	});

	it("closes all cached clients", async () => {
		const closes = [vi.fn(async () => undefined), vi.fn(async () => undefined)];
		mocks.createMCPClient
			.mockResolvedValueOnce({ close: closes[0], tools: vi.fn(async () => ({})) })
			.mockResolvedValueOnce({ close: closes[1], tools: vi.fn(async () => ({})) });
		const service = new McpService();

		await service.createClient(server({ id: "a" }));
		await service.createClient(server({ id: "b" }));
		await service.closeAllServers();

		expect(closes[0]).toHaveBeenCalled();
		expect(closes[1]).toHaveBeenCalled();
	});
});
