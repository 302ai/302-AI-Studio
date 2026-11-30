import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "@shared/storage/provider";
import type { Model } from "@shared/types";
import { ApiRequestError } from "./request";
import { DEFAULT_FALLBACK_RETRY_DELAY_MS, withGenerationFallback } from "./generation-fallback";

const model: Model = {
	id: "primary-model",
	name: "Primary",
	remark: "",
	providerId: "provider-1",
	capabilities: new Set(),
	type: "language",
	custom: false,
	enabled: true,
	collected: false,
	isFeatured: false,
};

const provider: ModelProvider = {
	id: "provider-1",
	name: "Provider",
	apiType: "openai",
	apiKey: "sk-test",
	baseUrl: "https://api.example.com/v1",
	enabled: true,
	status: "connected",
	websites: {
		official: "",
		apiKey: "",
		docs: "",
		models: "",
		defaultBaseUrl: "",
	},
};

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("withGenerationFallback", () => {
	it("returns the first successful result", async () => {
		const request = vi.fn(async () => "first");

		const result = await withGenerationFallback({
			operation: "test",
			model,
			provider,
			request,
		});

		expect(result).toBe("first");
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("falls back to the configured fallback model", async () => {
		const request = vi
			.fn<(modelId: string) => Promise<string>>()
			.mockRejectedValueOnce(new Error("primary failed"))
			.mockResolvedValueOnce("fallback");

		const promise = withGenerationFallback({
			operation: "test",
			model,
			provider,
			fallbackConfig: { model: { ...model, id: "fallback-model" }, provider },
			request,
		});
		await vi.advanceTimersByTimeAsync(DEFAULT_FALLBACK_RETRY_DELAY_MS);

		await expect(promise).resolves.toBe("fallback");
		expect(request.mock.calls.map(([id]) => id)).toEqual(["primary-model", "fallback-model"]);
	});

	it("gives up when the fallback resolves to the same model/provider", async () => {
		const request = vi.fn(async () => {
			throw new Error("failed");
		});

		const promise = withGenerationFallback({
			operation: "test",
			model,
			provider,
			fallbackConfig: { model, provider },
			request,
		});
		await vi.advanceTimersByTimeAsync(DEFAULT_FALLBACK_RETRY_DELAY_MS);

		await expect(promise).resolves.toBeNull();
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("returns null when the fallback also fails", async () => {
		const request = vi.fn(async () => {
			throw new Error("failed");
		});

		const promise = withGenerationFallback({
			operation: "test",
			model,
			provider,
			fallbackConfig: { model: { ...model, id: "fallback-model" }, provider },
			request,
		});
		await vi.advanceTimersByTimeAsync(DEFAULT_FALLBACK_RETRY_DELAY_MS);

		await expect(promise).resolves.toBeNull();
		expect(request).toHaveBeenCalledTimes(2);
	});

	it("does not fall back for invalid requests", async () => {
		const request = vi.fn(async () => {
			throw new ApiRequestError("bad request", "INVALID_REQUEST", 400);
		});

		const result = await withGenerationFallback({
			operation: "test",
			model,
			provider,
			request,
		});

		expect(result).toBeNull();
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("never falls back after a caller abort", async () => {
		const controller = new AbortController();
		const request = vi.fn(async () => {
			controller.abort();
			throw new DOMException("Aborted", "AbortError");
		});

		await expect(
			withGenerationFallback({
				operation: "test",
				model,
				provider,
				signal: controller.signal,
				request,
			}),
		).rejects.toHaveProperty("name", "AbortError");
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("rejects immediately when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const request = vi.fn(async () => "unused");

		await expect(
			withGenerationFallback({
				operation: "test",
				model,
				provider,
				signal: controller.signal,
				request,
			}),
		).rejects.toHaveProperty("name", "AbortError");
		expect(request).not.toHaveBeenCalled();
	});

	it("aborts during the fallback delay", async () => {
		const controller = new AbortController();
		const request = vi.fn(async () => {
			throw new Error("failed");
		});

		const promise = withGenerationFallback({
			operation: "test",
			model,
			provider,
			signal: controller.signal,
			request,
		});
		const expectation = expect(promise).rejects.toHaveProperty("name", "AbortError");
		await vi.advanceTimersByTimeAsync(DEFAULT_FALLBACK_RETRY_DELAY_MS / 2);
		controller.abort();
		await vi.advanceTimersByTimeAsync(DEFAULT_FALLBACK_RETRY_DELAY_MS);

		await expectation;
		expect(request).toHaveBeenCalledTimes(1);
	});
});
