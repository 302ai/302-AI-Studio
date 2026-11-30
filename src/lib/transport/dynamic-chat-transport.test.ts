import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@shared/logger", () => ({
	createLogger: () => ({
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		fatal: vi.fn(),
	}),
}));

import {
	clearPendingResultMetadata,
	consumePendingResultMetadata,
	createUIStreamInterceptFetch,
	pendingResultMetadata,
} from "./dynamic-chat-transport";

function sseResponse(chunks: readonly string[]): Response {
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) {
					controller.enqueue(encoder.encode(chunk));
				}
				controller.close();
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function chatInit(threadId: string, signal?: AbortSignal): RequestInit {
	return {
		method: "POST",
		body: JSON.stringify({ threadId, messages: [] }),
		signal,
	};
}

afterEach(() => {
	clearPendingResultMetadata();
});

describe("createUIStreamInterceptFetch", () => {
	it("forwards SSE text, captures metadata/errors and forwards [DONE]", async () => {
		const inner = vi.fn(async () =>
			sseResponse([
				'data: {"type":"text-delta","delta":"hi"}\n\n',
				'data: {"type":"message-metadata","metadata":{"session_id":"s1"}}\n\n',
				'data: {"type":"error","errorText":"deploy failed"}\n\n',
				"data: [DONE]\n\n",
			]),
		);
		const intercepted = createUIStreamInterceptFetch(inner as unknown as typeof fetch);

		const response = await intercepted("http://localhost/chat", chatInit("thread-1"));
		const body = await response.text();

		expect(body).toContain('"delta":"hi"');
		expect(body).toContain("[DONE]");
		expect(body).not.toContain("message-metadata");
		expect(body).not.toContain('"type":"error"');

		expect(consumePendingResultMetadata("thread-1")).toEqual({
			session_id: "s1",
			deployError: "deploy failed",
		});
		expect(consumePendingResultMetadata("thread-1")).toBeNull();
		expect(pendingResultMetadata).toBeNull();
	});

	it("keeps metadata isolated per thread", async () => {
		let currentThread = "";
		const inner = vi.fn(async () =>
			sseResponse([
				`data: {"type":"message-metadata","metadata":{"session_id":"${currentThread}"}}\n\n`,
				"data: [DONE]\n\n",
			]),
		);
		const intercepted = createUIStreamInterceptFetch(inner as unknown as typeof fetch);

		currentThread = "a";
		const first = await intercepted("http://localhost/chat", chatInit("a"));
		await first.text();

		currentThread = "b";
		const second = await intercepted("http://localhost/chat", chatInit("b"));
		await second.text();

		expect(consumePendingResultMetadata("a")).toMatchObject({ session_id: "a" });
		expect(consumePendingResultMetadata("b")).toMatchObject({ session_id: "b" });
	});

	it("cancels cleanly when the caller aborts", async () => {
		const encoder = new TextEncoder();
		const inner = vi.fn(
			async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode('data: {"type":"text-delta"}\n\n'));
						},
					}),
				),
		);
		const intercepted = createUIStreamInterceptFetch(inner as unknown as typeof fetch);
		const controller = new AbortController();

		const response = await intercepted(
			"http://localhost/chat",
			chatInit("thread-1", controller.signal),
		);
		const reader = response.body?.getReader();
		await reader?.read();
		controller.abort();

		let text = "";
		while (reader) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			text += new TextDecoder().decode(value);
		}
		expect(typeof text).toBe("string");
	});

	it("returns responses without a body unchanged", async () => {
		const inner = vi.fn(async () => new Response(null, { status: 204 }));
		const intercepted = createUIStreamInterceptFetch(inner as unknown as typeof fetch);

		const response = await intercepted("http://localhost/chat", chatInit("thread-1"));

		expect(response.status).toBe(204);
	});
});
