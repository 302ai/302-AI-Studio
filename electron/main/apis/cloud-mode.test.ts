import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RestartDockerRequest } from "@shared/storage/cloud-mode";

const mocks = vi.hoisted(() => ({
	call: vi.fn(),
	get: vi.fn(),
	post: vi.fn(),
}));

vi.mock("./core/_302ai-ky", () => {
	const ky = Object.assign((...args: unknown[]) => mocks.call(...args), {
		get: mocks.get,
		post: mocks.post,
	});
	return { _302AIKy: ky, create302AIKy: () => ky };
});

vi.mock("@electron/main/services/storage-service/provider-storage", () => ({
	providerStorage: {
		get302AIBaseUrlWithoutV1: vi.fn(async () => "https://api.302ai.com"),
	},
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

import { getSandboxHealthStatus, restartDocker } from "./cloud-mode";

beforeEach(() => {
	mocks.call.mockReset();
	mocks.get.mockReset();
	mocks.post.mockReset();
});

describe("restartDocker", () => {
	it("rejects invalid requests before making a network call", async () => {
		const invalid = { instanceName: 123 } as unknown as RestartDockerRequest;

		await expect(restartDocker(invalid)).rejects.toMatchObject({
			name: "CloudModeApiError",
			code: "INVALID_REQUEST",
		});
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("passes the abort signal and validates the response", async () => {
		mocks.post.mockReturnValue({
			json: vi.fn(async () => ({ success: true, instance_name: "instance-1" })),
		});
		const controller = new AbortController();

		const result = await restartDocker(
			{ instanceName: "instance-1", openclawConfigContent: "{}" },
			controller.signal,
		);

		expect(result).toEqual({ success: true, instanceName: "instance-1" });
		const [, options] = mocks.post.mock.calls[0] as [string, Record<string, unknown>];
		expect(options.signal).toBe(controller.signal);
	});
});

describe("getSandboxHealthStatus", () => {
	it("rejects invalid response payloads", async () => {
		mocks.call.mockReturnValue({
			json: vi.fn(async () => ({ status: 123 })),
		});

		await expect(getSandboxHealthStatus("127.0.0.1", 8123)).rejects.toMatchObject({
			name: "CloudModeApiError",
			code: "INVALID_RESPONSE",
		});
	});
});
