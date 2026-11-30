import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "@shared/storage/provider";
import { getAllModels, getModelsByProvider } from "./models";

function provider(overrides: Partial<ModelProvider> = {}): ModelProvider {
	return {
		id: "p1",
		name: "Provider",
		apiType: "openai",
		apiKey: "sk-secret",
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
		...overrides,
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("getModelsByProvider", () => {
	it("requests the provider endpoint with auth headers and parses models", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({ data: [{ id: "gpt-4o" }] }));
		vi.stubGlobal("fetch", fetchMock);

		const result = await getModelsByProvider(provider());

		expect(result.success).toBe(true);
		expect(result.data?.models).toHaveLength(1);
		expect(result.data?.models[0]?.id).toBe("gpt-4o");
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://api.example.com/v1/models?llm=1&include_custom_models=1");
		expect(init.headers).toMatchObject({ Authorization: "Bearer sk-secret" });
	});

	it("parses Gemini model names and keeps the API key encoded", async () => {
		const fetchMock = vi.fn(async () =>
			jsonResponse({ models: [{ name: "models/gemini-2.0-flash" }] }),
		);
		vi.stubGlobal("fetch", fetchMock);

		const result = await getModelsByProvider(
			provider({
				apiType: "gemini",
				apiKey: "key with space",
				baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			}),
		);

		expect(result.data?.models[0]?.id).toBe("gemini-2.0-flash");
		const [url] = fetchMock.mock.calls[0] as unknown as [string];
		expect(url).toContain("key=key%20with%20space");
	});

	it("ignores malformed model entries", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ data: [null, {}, { id: 42 }, { id: "ok" }] })),
		);

		const result = await getModelsByProvider(provider());

		expect(result.data?.models.map((model) => model.id)).toEqual(["ok"]);
	});

	it("returns a failure result for non-2xx responses", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ error: "denied" }, 401)),
		);

		const result = await getModelsByProvider(provider());

		expect(result.success).toBe(false);
		expect(result.error).toContain("denied");
	});

	it("propagates caller aborts", async () => {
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

		const promise = getModelsByProvider(provider(), controller.signal);
		controller.abort();

		await expect(promise).rejects.toHaveProperty("name", "AbortError");
	});
});

describe("getAllModels", () => {
	it("aggregates successful providers and reports partial failures", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(jsonResponse({ data: [{ id: "model-a" }] }))
			.mockResolvedValueOnce(jsonResponse({ error: "offline" }, 500));
		vi.stubGlobal("fetch", fetchMock);

		const result = await getAllModels([
			provider({ id: "p1" }),
			provider({ id: "p2", name: "Second" }),
			provider({ id: "p3", enabled: false }),
		]);

		expect(result.success).toBe(true);
		expect(result.data?.models.map((model) => model.id)).toEqual(["model-a"]);
		expect(result.error).toContain("offline");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});
