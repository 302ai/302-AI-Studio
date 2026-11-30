import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeAgentType } from "@shared/storage/code-agent";

const mocks = vi.hoisted(() => ({
	post: vi.fn(),
	get: vi.fn(),
	logs: [] as Array<{ level: string; message: string; args: unknown[] }>,
}));

vi.mock("./core/_302ai-ky", () => ({
	_302AIKy: { post: mocks.post, get: mocks.get },
	create302AIKy: vi.fn(() => ({ post: mocks.post, get: mocks.get })),
}));

vi.mock("./core/code-agent-ky", () => ({
	localCodeAgentKy: { post: mocks.post, get: mocks.get },
}));

vi.mock("./utils", () => ({
	getCodeAgentKyByMode: () => ({ post: mocks.post, get: mocks.get }),
	getCodeAgentKyBySandboxId: () => ({ post: mocks.post, get: mocks.get }),
}));

vi.mock("../services/storage-service/provider-storage", () => ({
	providerStorage: {
		get302AIBaseUrlWithoutV1: vi.fn(async () => "https://api.302ai.com"),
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

import { batchUploadFile } from "./code-agent";

const mode: CodeAgentType = "remote";

beforeEach(() => {
	mocks.post.mockReset();
	mocks.get.mockReset();
	mocks.logs.length = 0;
});

describe("batchUploadFile", () => {
	it("sends the request with timeout and optional abort signal", async () => {
		const json = vi.fn(async () => ({
			success: true,
			result: [{ success: true, file: { save_path: "/tmp/a" } }],
		}));
		mocks.post.mockReturnValue({ json });
		const controller = new AbortController();

		const result = await batchUploadFile(
			{
				sandbox_id: "sandbox-1",
				file_list: [{ content: "data:text/plain;base64,QQ==", save_path: "/tmp/a" }],
			},
			mode,
			controller.signal,
		);

		expect(result.result).toHaveLength(1);
		const [path, options] = mocks.post.mock.calls[0] as [string, Record<string, unknown>];
		expect(path).toBe("302/claude-code/sandbox/file/upload/batch");
		expect(options).toMatchObject({ timeout: 300000, signal: controller.signal });
	});

	it("throws for invalid response payloads", async () => {
		mocks.post.mockReturnValue({
			json: vi.fn(async () => ({ success: "yes", result: [] })),
		});

		await expect(
			batchUploadFile({ sandbox_id: "sandbox-1", file_list: [] }, mode),
		).rejects.toThrow("Invalid response format");
	});
});
