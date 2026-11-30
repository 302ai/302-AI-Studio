import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	logs: [] as Array<{ level: string; message: string; args: unknown[] }>,
}));

vi.mock("ky", () => ({
	default: { get: mocks.get },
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

import { fetch302AIToolDetail, fetch302AIToolList, fetch302AIUserInfo } from "./ai-applications";

beforeEach(() => {
	mocks.get.mockReset();
	mocks.logs.length = 0;
});

describe("fetch302AIUserInfo", () => {
	it("validates the response and forwards the abort signal", async () => {
		mocks.get.mockReturnValue({
			json: vi.fn(async () => ({ code: 0, data: { uid: 123 } })),
		});
		const controller = new AbortController();

		const result = await fetch302AIUserInfo("sk-key", controller.signal);

		expect(result.data.uid).toBe(123);
		const [, options] = mocks.get.mock.calls[0] as [string, Record<string, unknown>];
		expect(options).toMatchObject({
			signal: controller.signal,
			timeout: 180000,
			headers: expect.objectContaining({
				Authorization: "Bearer sk-key",
			}),
		});
	});

	it("rejects invalid payloads without leaking the API key", async () => {
		mocks.get.mockReturnValue({
			json: vi.fn(async () => ({ code: 0, data: { uid: {} } })),
		});

		await expect(fetch302AIUserInfo("sk-super-secret-key")).rejects.toThrow(
			"Failed to fetch 302.AI user info",
		);
		expect(JSON.stringify(mocks.logs)).not.toContain("sk-super-secret-key");
	});
});

describe("fetch302AIToolList", () => {
	it("filters disabled tools and appends local tools", async () => {
		mocks.get.mockReturnValue({
			json: vi.fn(async () => ({
				data: {
					data: [
						{
							tool_id: 1,
							tool_name: "Enabled",
							tool_description: "",
							enable: true,
							category_name: "cat",
							category_id: 1,
						},
						{
							tool_id: 9,
							tool_name: "Removed",
							tool_description: "",
							enable: true,
							category_name: "cat",
							category_id: 1,
						},
						{
							tool_id: 2,
							tool_name: "Disabled",
							tool_description: "",
							enable: false,
							category_name: "cat",
							category_id: 1,
						},
					],
				},
			})),
		});

		const tools = await fetch302AIToolList("en");

		expect(tools.some((tool) => tool.tool_name === "Enabled")).toBe(true);
		expect(tools.some((tool) => tool.tool_name === "Removed")).toBe(false);
		expect(tools.some((tool) => tool.tool_name === "Disabled")).toBe(false);
		expect(tools.some((tool) => tool.tool_id === 9999)).toBe(true);
	});
});

describe("fetch302AIToolDetail", () => {
	it("throws for invalid payloads and redacts api keys in logs", async () => {
		mocks.get.mockReturnValue({
			json: vi.fn(async () => ({
				data: { app_box_detail: { bad: { api_key: "sk-leaked-value", url: 1 } } },
			})),
		});

		await expect(fetch302AIToolDetail("sk-query-secret")).rejects.toThrow(
			"Failed to fetch 302.AI tool detail",
		);
		const logs = JSON.stringify(mocks.logs);
		expect(logs).not.toContain("sk-leaked-value");
		expect(logs).not.toContain("sk-query-secret");
	});
});
