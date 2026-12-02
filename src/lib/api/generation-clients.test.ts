import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "$lib/types/chat";
import type { ModelProvider } from "@shared/storage/provider";
import type { Model } from "@shared/types";
import { generateContextSummary } from "./context-summary-generation";
import { generateSuggestions } from "./suggestions-generation";
import { decomposeTasks } from "./task-decomposer";
import { generateTitle } from "./title-generation";

const messages: ChatMessage[] = [
	{ id: "m1", role: "user", parts: [{ type: "text", text: "hello" }] },
];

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
	apiKey: "sk-test-secret",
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

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("generateTitle", () => {
	it("sends the contract body and normalizes the result", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ title: "Title", summary: "Summary" }));
		vi.stubGlobal("fetch", fetchMock);

		const result = await generateTitle(messages, model, provider, 9000, "previous", false);

		expect(result).toEqual({ title: "Title", summary: "Summary" });
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("http://localhost:9000/generate-title");
		expect(JSON.parse(String(init.body))).toMatchObject({
			model: "primary-model",
			apiKey: "sk-test-secret",
			baseUrl: "https://api.example.com/v1",
			providerType: "openai",
			previousSummary: "previous",
			isFirstGeneration: false,
		});
	});

	it("falls back to the chat model after a server failure", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(jsonResponse({ error: "boom", code: "GENERATION_FAILED" }, 500))
			.mockResolvedValueOnce(jsonResponse({ title: "Fallback", summary: "" }));
		vi.stubGlobal("fetch", fetchMock);

		const promise = generateTitle(messages, model, provider, 8089, undefined, false, {
			model: { ...model, id: "fallback-model" },
			provider,
		});
		await vi.advanceTimersByTimeAsync(500);

		await expect(promise).resolves.toEqual({ title: "Fallback", summary: "" });
		const secondBody = JSON.parse(
			String((fetchMock.mock.calls[1]?.[1] as RequestInit).body),
		) as { model: string };
		expect(secondBody.model).toBe("fallback-model");
	});

	it("propagates caller aborts without a fallback request", async () => {
		const controller = new AbortController();
		const fetchMock = vi.fn(
			async (_url: RequestInfo | URL, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () =>
						reject(new DOMException("Aborted", "AbortError")),
					);
				}),
		);
		vi.stubGlobal("fetch", fetchMock);

		const promise = generateTitle(
			messages,
			model,
			provider,
			8089,
			undefined,
			false,
			{ model, provider },
			controller.signal,
		);
		controller.abort();

		await expect(promise).rejects.toHaveProperty("name", "AbortError");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("returns null for an invalid request without retrying", async () => {
		const fetchMock = vi.fn(async () =>
			jsonResponse({ error: "invalid", code: "INVALID_REQUEST" }, 400),
		);
		vi.stubGlobal("fetch", fetchMock);

		await expect(generateTitle(messages, model, provider, 8089)).resolves.toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

describe("generateContextSummary", () => {
	it("returns the summary string", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ summary: "compressed" })),
		);

		await expect(generateContextSummary(messages, model, provider, 8089)).resolves.toBe(
			"compressed",
		);
	});

	it("returns an empty string for malformed payloads", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ summary: 42 })),
		);

		await expect(generateContextSummary(messages, model, provider, 8089)).resolves.toBe("");
	});
});

describe("generateSuggestions", () => {
	it("filters non-string suggestions", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ suggestions: ["a", 1, "b"] })),
		);

		await expect(
			generateSuggestions(messages, model, provider, "en", 3, 8089),
		).resolves.toEqual(["a", "b"]);
	});

	it("returns [] for malformed payloads and aborts", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ suggestions: "not-an-array" })),
		);
		await expect(
			generateSuggestions(messages, model, provider, "en", 3, 8089),
		).resolves.toEqual([]);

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

		const promise = generateSuggestions(
			messages,
			model,
			provider,
			"en",
			3,
			8089,
			undefined,
			controller.signal,
		);
		controller.abort();
		await expect(promise).resolves.toEqual([]);
	});
});

describe("decomposeTasks", () => {
	it("retries the POST and returns task contents", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(jsonResponse({ error: "busy" }, 503))
			.mockResolvedValueOnce(
				jsonResponse({
					tasks: [
						{ id: "1", content: "first" },
						{ id: "2", content: "second" },
					],
				}),
			);
		vi.stubGlobal("fetch", fetchMock);

		const promise = decomposeTasks("build", 2, model, provider, 8089);
		await vi.advanceTimersByTimeAsync(500);

		await expect(promise).resolves.toEqual(["first", "second"]);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
		expect(JSON.parse(String(init.body))).toMatchObject({
			requirement: "build",
			count: 2,
			model: "primary-model",
		});
	});

	it("returns [] for an invalid task shape", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ tasks: "bad" })),
		);

		await expect(decomposeTasks("build", 2, model, provider, 8089)).resolves.toEqual([]);
	});

	it("propagates aborts", async () => {
		const controller = new AbortController();
		const fetchMock = vi.fn(
			async (_url: RequestInfo | URL, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () =>
						reject(new DOMException("Aborted", "AbortError")),
					);
				}),
		);
		vi.stubGlobal("fetch", fetchMock);

		const promise = decomposeTasks("build", 2, model, provider, 8089, controller.signal);
		controller.abort();

		await expect(promise).rejects.toHaveProperty("name", "AbortError");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});
