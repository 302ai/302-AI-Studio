import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ApiRequestError,
	createTimeoutSignal,
	fetchJson,
	fetchJsonWithRetry,
	parseApiError,
	sleepWithSignal,
} from "./request";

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

describe("parseApiError", () => {
	it("parses the unified {error, code} protocol", async () => {
		const error = await parseApiError(
			jsonResponse({ error: "Invalid request body", code: "INVALID_REQUEST" }, 400),
			"fallback",
		);

		expect(error).toBeInstanceOf(ApiRequestError);
		expect(error.message).toBe("Invalid request body");
		expect(error.code).toBe("INVALID_REQUEST");
		expect(error.status).toBe(400);
	});

	it("parses legacy nested error payloads", async () => {
		const error = await parseApiError(
			jsonResponse({ error: { message: "nested", code: "NESTED" } }, 500),
			"fallback",
		);
		expect(error.message).toBe("nested");
		expect(error.code).toBe("NESTED");
	});

	it("falls back for non-JSON bodies", async () => {
		const error = await parseApiError(new Response("oops", { status: 502 }), "fallback");
		expect(error.message).toBe("fallback");
		expect(error.code).toBe("HTTP_502");
	});
});

describe("fetchJson", () => {
	it("passes the abort signal and parses JSON", async () => {
		const controller = new AbortController();
		const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
		vi.stubGlobal("fetch", fetchMock);

		const result = await fetchJson<{ ok: boolean }>(
			"http://localhost/test",
			{ method: "POST" },
			{ signal: controller.signal },
		);

		expect(result).toEqual({ ok: true });
		const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
		expect(init.signal).toBeDefined();
	});

	it("throws a typed error for non-2xx responses", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ error: "nope", code: "GENERATION_FAILED" }, 500)),
		);

		await expect(fetchJson("http://localhost/test", {})).rejects.toMatchObject({
			name: "ApiRequestError",
			code: "GENERATION_FAILED",
			status: 500,
		});
	});

	it("throws INVALID_RESPONSE for malformed JSON", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("not json", { status: 200 })),
		);

		await expect(fetchJson("http://localhost/test", {})).rejects.toMatchObject({
			code: "INVALID_RESPONSE",
		});
	});
});

describe("fetchJsonWithRetry", () => {
	it("retries retryable server errors", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(jsonResponse({ error: "boom" }, 500))
			.mockResolvedValueOnce(jsonResponse({ ok: true }));
		vi.stubGlobal("fetch", fetchMock);

		const promise = fetchJsonWithRetry<{ ok: boolean }>(
			"http://localhost/test",
			{},
			{ retries: 1, retryDelayMs: 10 },
		);
		await vi.advanceTimersByTimeAsync(10);
		await expect(promise).resolves.toEqual({ ok: true });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("does not retry caller aborts", async () => {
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

		const promise = fetchJsonWithRetry(
			"http://localhost/test",
			{},
			{ retries: 3, signal: controller.signal },
		);
		controller.abort();

		await expect(promise).rejects.toHaveProperty("name", "AbortError");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

describe("createTimeoutSignal", () => {
	it("forwards caller aborts", () => {
		const controller = new AbortController();
		const { signal, cleanup } = createTimeoutSignal(controller.signal, undefined);
		controller.abort();
		expect(signal?.aborted).toBe(true);
		cleanup();
	});

	it("aborts on timeout", async () => {
		const { signal, cleanup } = createTimeoutSignal(undefined, 10);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(signal?.aborted).toBe(true);
		cleanup();
	});
});

describe("sleepWithSignal", () => {
	it("rejects immediately when already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(sleepWithSignal(10, controller.signal)).rejects.toHaveProperty(
			"name",
			"AbortError",
		);
	});
});
