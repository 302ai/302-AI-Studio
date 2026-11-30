import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	logs: [] as Array<{ level: string; message: string; args: unknown[] }>,
	proxyAgent: vi.fn(),
	undiciFetch: vi.fn(),
	getProxySettings: vi.fn(),
}));

vi.mock("undici", () => ({
	ProxyAgent: mocks.proxyAgent,
	fetch: mocks.undiciFetch,
}));

vi.mock("../services/storage-service/general-settings-storage", () => ({
	generalSettingsStorage: { getProxySettings: mocks.getProxySettings },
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

import { clearProxyAgentCache, createProxyFetch, getProxyAgent } from "./proxy-helper";

function settings(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { enabled: true, host: "proxy.local", port: 8080, ...overrides };
}

beforeEach(() => {
	clearProxyAgentCache();
	mocks.logs.length = 0;
	mocks.getProxySettings.mockReset();
	mocks.proxyAgent.mockReset();
	mocks.undiciFetch.mockReset();
	mocks.proxyAgent.mockImplementation(() => ({ kind: "agent" }));
	mocks.getProxySettings.mockResolvedValue(settings());
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("getProxyAgent", () => {
	it("returns undefined for invalid ports without constructing an agent", async () => {
		mocks.getProxySettings.mockResolvedValue(settings({ port: 70000 }));

		await expect(getProxyAgent()).resolves.toBeUndefined();
		expect(mocks.proxyAgent).not.toHaveBeenCalled();
	});

	it("caches the agent for the same proxy URL", async () => {
		const first = await getProxyAgent();
		const second = await getProxyAgent();

		expect(first).toBe(second);
		expect(mocks.proxyAgent).toHaveBeenCalledTimes(1);
	});

	it("falls back to undefined when ProxyAgent construction fails", async () => {
		mocks.proxyAgent.mockImplementation(() => {
			throw new Error("bad proxy");
		});

		await expect(getProxyAgent()).resolves.toBeUndefined();
	});
});

describe("createProxyFetch", () => {
	it("returns the standard fetch when proxy is disabled", async () => {
		const globalFetch = vi.fn();
		vi.stubGlobal("fetch", globalFetch);
		mocks.getProxySettings.mockResolvedValue(settings({ enabled: false }));

		const proxyFetch = await createProxyFetch();
		await proxyFetch("https://api.example.com");

		expect(globalFetch).toHaveBeenCalledTimes(1);
	});

	it("bypasses the proxy for localhost", async () => {
		const globalFetch = vi.fn(async () => new Response("ok"));
		vi.stubGlobal("fetch", globalFetch);

		const proxyFetch = await createProxyFetch();
		await proxyFetch("http://localhost:8089/chat");

		expect(globalFetch).toHaveBeenCalledTimes(1);
		expect(mocks.undiciFetch).not.toHaveBeenCalled();
	});

	it("uses the proxy for external URLs and redacts credentials in logs", async () => {
		vi.stubGlobal("fetch", vi.fn());
		mocks.undiciFetch.mockResolvedValue(new Response("ok"));

		const proxyFetch = await createProxyFetch();
		await proxyFetch("https://api.example.com/models?apikey=super-secret");

		expect(mocks.undiciFetch).toHaveBeenCalledTimes(1);
		const init = mocks.undiciFetch.mock.calls[0]?.[1] as { dispatcher?: unknown };
		expect(init.dispatcher).toBeDefined();
		expect(JSON.stringify(mocks.logs)).not.toContain("super-secret");
	});

	it("falls back to direct fetch when the proxy cannot be created", async () => {
		const globalFetch = vi.fn(async () => new Response("ok"));
		vi.stubGlobal("fetch", globalFetch);
		mocks.proxyAgent.mockImplementation(() => {
			throw new Error("bad proxy");
		});

		const proxyFetch = await createProxyFetch();
		await proxyFetch("https://api.example.com/models");

		expect(globalFetch).toHaveBeenCalledTimes(1);
		expect(mocks.undiciFetch).not.toHaveBeenCalled();
	});
});
