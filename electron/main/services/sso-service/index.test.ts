import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	openExternal: vi.fn(),
	logs: [] as Array<{ level: string; message: string; args: unknown[] }>,
}));

vi.mock("electron", () => ({
	shell: { openExternal: mocks.openExternal },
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

import { SsoService } from "./index";

const invokeEvent = {} as Parameters<SsoService["waitForSsoCallback"]>[0];

beforeEach(() => {
	vi.useFakeTimers();
	mocks.openExternal.mockReset();
	mocks.openExternal.mockResolvedValue(undefined);
	mocks.logs.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
});

describe("SsoService", () => {
	it("opens the SSO URL with a language path and validates the port", async () => {
		const service = new SsoService();

		await expect(
			service.openSsoLogin(invokeEvent, 0, "en", "https://api.302ai.cn/v1"),
		).resolves.toEqual({ success: false, error: "Invalid local server port" });

		await expect(
			service.openSsoLogin(invokeEvent, 8089, "en", "https://api.302ai.cn/v1"),
		).resolves.toEqual({ success: true });
		const url = String(mocks.openExternal.mock.calls[0]?.[0]);
		expect(url).toContain("https://302ai.cn/sso/login");
		expect(decodeURIComponent(url)).toContain("http://localhost:8089/sso/callback/en");
	});

	it("resolves a pending wait with the trimmed API key", async () => {
		const service = new SsoService();
		const promise = service.waitForSsoCallback(invokeEvent, 10_000);

		service.handleSsoCallbackFromServer("  sk-key  ");
		await expect(promise).resolves.toEqual({ success: true, apiKey: "sk-key" });
	});

	it("ignores empty keys and times out", async () => {
		const service = new SsoService();
		const promise = service.waitForSsoCallback(invokeEvent, 1000);

		service.handleSsoCallbackFromServer("   ");
		await vi.advanceTimersByTimeAsync(1000);

		await expect(promise).resolves.toEqual({
			success: false,
			error: "SSO login timed out",
		});
	});

	it("supersedes a previous pending wait", async () => {
		const service = new SsoService();
		const first = service.waitForSsoCallback(invokeEvent, 1000);
		const second = service.waitForSsoCallback(invokeEvent, 1000);

		await expect(first).resolves.toEqual({
			success: false,
			error: "SSO login superseded by a new request",
		});

		service.handleSsoCallbackFromServer("sk-second");
		await expect(second).resolves.toEqual({ success: true, apiKey: "sk-second" });
	});

	it("resolves cancellation instead of leaking the waiter", async () => {
		const service = new SsoService();
		const promise = service.waitForSsoCallback(invokeEvent, 10_000);

		service.cancelSsoLogin(invokeEvent);

		await expect(promise).resolves.toEqual({
			success: false,
			error: "SSO login cancelled",
		});
	});
});
