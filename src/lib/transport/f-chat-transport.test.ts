import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "$lib/types/chat";
import type { UIMessageChunk } from "ai";
import { FChatTransport, type HF } from "./f-chat-transport";

function emptyChunkStream(): ReadableStream<UIMessageChunk> {
	return new ReadableStream<UIMessageChunk>({
		start(controller) {
			controller.close();
		},
	});
}

const options = {
	chatId: "chat-1",
	messages: [] as ChatMessage[],
	trigger: "submit-message" as const,
	messageId: "m1",
	metadata: undefined,
	headers: new Headers({ "x-base": "1" }),
	body: { base: true },
	abortSignal: new AbortController().signal,
};

describe("FChatTransport", () => {
	it("resolves handler factories and merges request inputs", async () => {
		const handler = vi.fn<HF>(async () => emptyChunkStream());
		const transport = new FChatTransport<ChatMessage>({
			handler: () => handler,
			headers: { "x-base": "1" },
			body: { base: true },
			prepareSendMessagesRequest: ({ body }) => ({
				body: { ...body, prepared: true },
				headers: { "x-prepared": "1" },
			}),
		});

		const stream = await transport.sendMessages(options);

		expect(stream).toBeInstanceOf(ReadableStream);
		expect(handler).toHaveBeenCalledWith(
			expect.objectContaining({
				chatId: "chat-1",
				body: { base: true, prepared: true },
				headers: { "x-prepared": "1" },
				abortSignal: options.abortSignal,
			}),
		);
	});

	it("calls a direct HF handler instead of invoking it as a factory", async () => {
		const handler = vi.fn<HF>(async () => emptyChunkStream());
		const transport = new FChatTransport<ChatMessage>({ handler });

		await transport.sendMessages({
			...options,
			headers: undefined,
			body: undefined,
		});

		expect(handler).toHaveBeenCalledTimes(1);
	});

	it("rejects before calling the handler when already aborted", async () => {
		const handler = vi.fn<HF>(async () => emptyChunkStream());
		const controller = new AbortController();
		controller.abort();
		const transport = new FChatTransport<ChatMessage>({ handler });

		await expect(
			transport.sendMessages({ ...options, abortSignal: controller.signal }),
		).rejects.toHaveProperty("name", "AbortError");
		expect(handler).not.toHaveBeenCalled();
	});

	it("rejects when the handler returns an invalid stream", async () => {
		const transport = new FChatTransport<ChatMessage>({
			handler: (async () => null) as unknown as HF,
		});

		await expect(transport.sendMessages(options)).rejects.toThrow(
			"did not return a ReadableStream",
		);
	});
});
