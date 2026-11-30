import type { UIMessage, UIMessageChunk } from "ai";

export function makeUIMessage(
	text: string,
	role: "user" | "assistant" = "user",
	id = `msg-${role}-${text.length}`,
): UIMessage {
	return {
		id,
		role,
		parts: [{ type: "text", text }],
	};
}

export function sseTextEvent(payload: unknown): string {
	return `data: ${JSON.stringify(payload)}\n\n`;
}

export function createSSEStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});
}

export function createSSEResponse(chunks: readonly string[]): Response {
	return new Response(createSSEStream(chunks), {
		headers: { "content-type": "text/event-stream" },
	});
}

export async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let result = "";

	while (true) {
		const { done, value } = await reader.read();
		if (done) {
			return result + decoder.decode();
		}
		result += decoder.decode(value, { stream: true });
	}
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
	return readStreamText(stream);
}

export function createUIMessageChunkStream(text = "hello"): ReadableStream<UIMessageChunk> {
	const chunks: UIMessageChunk[] = [
		{ type: "start", messageId: "mock-message" },
		{ type: "start-step" },
		{ type: "text-start", id: "text-1" },
		{ type: "text-delta", id: "text-1", delta: text },
		{ type: "text-end", id: "text-1" },
		{ type: "finish-step" },
		{ type: "finish" },
	];

	return new ReadableStream<UIMessageChunk>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(chunk);
			}
			controller.close();
		},
	});
}

/** Extract all `data:` payloads from an SSE response body. */
export function parseSSEPayloads(body: string): unknown[] {
	return body
		.split("\n\n")
		.map((block) => block.trim())
		.filter((block) => block.startsWith("data: "))
		.map((block) => {
			const raw = block.slice(6).trim();
			if (raw === "[DONE]") {
				return "[DONE]";
			}
			try {
				return JSON.parse(raw) as unknown;
			} catch {
				return raw;
			}
		});
}
