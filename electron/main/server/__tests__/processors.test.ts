import { describe, expect, it, vi } from "vitest";
import { ClaudeCodeProcessor, createClaudeCodeFetch } from "../claude-code-processor";
import { CitationsProcessor, createCitationsFetch } from "../citations-processor";
import { createSSEResponse, readStreamText, sseTextEvent } from "./test-helpers";

function claudeEvent(event: unknown): string {
	return sseTextEvent({ type: "stream_event", event });
}

describe("CitationsProcessor", () => {
	it("passes through ordinary deltas", () => {
		const processor = new CitationsProcessor();
		const output = processor.processSSEChunk(
			'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n',
		);

		expect(output).toContain('"content":"hi"');
	});

	it("deduplicates citations and appends them to the stop delta", () => {
		const processor = new CitationsProcessor();

		processor.processSSEChunk(
			`data: ${JSON.stringify({
				citations: ["https://a.example", "https://b.example"],
				choices: [{ delta: { content: "partial" }, finish_reason: null }],
			})}\n`,
		);
		processor.processSSEChunk(
			`data: ${JSON.stringify({
				citations: ["https://b.example", "https://c.example"],
				choices: [{ delta: { content: "" }, finish_reason: null }],
			})}\n`,
		);

		const output = processor.processSSEChunk(
			`data: ${JSON.stringify({
				choices: [{ delta: { content: "done" }, finish_reason: "stop" }],
			})}\n`,
		);

		expect(output).toContain("- [1] https://a.example");
		expect(output).toContain("- [2] https://b.example");
		expect(output).toContain("- [3] https://c.example");
		expect(output.match(/https:\/\/b\.example/g)).toHaveLength(1);
	});

	it("preserves the [DONE] marker", () => {
		const processor = new CitationsProcessor();
		expect(processor.processSSEChunk("data: [DONE]\n")).toContain("data: [DONE]");
	});

	it("flushes a final line without a trailing newline", () => {
		const processor = new CitationsProcessor();
		expect(
			processor.processSSEChunk(
				'data: {"choices":[{"delta":{"content":"tail"},"finish_reason":"stop"}]}',
			),
		).toBe("");
		expect(processor.flushBuffer()).toContain('"content":"tail"');
	});

	it("throws for an upstream error payload on a non-data line", () => {
		const processor = new CitationsProcessor();
		expect(() => processor.processSSEChunk('{"error":{"message":"upstream"}}\n')).toThrow(
			"upstream",
		);
	});
});

describe("createCitationsFetch", () => {
	it("adds provider options to the request body and appends citations", async () => {
		const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
			createSSEResponse([
				`data: ${JSON.stringify({
					citations: ["https://source.example"],
					choices: [{ delta: { content: "" }, finish_reason: null }],
				})}\n\n`,
				`data: ${JSON.stringify({
					choices: [{ delta: { content: "answer" }, finish_reason: "stop" }],
				})}\n\n`,
				"data: [DONE]\n\n",
			]),
		);

		const wrappedFetch = createCitationsFetch(
			{ "web-search": true },
			fetchMock as unknown as typeof fetch,
		);
		const response = await wrappedFetch("https://upstream.example/chat", {
			method: "POST",
			body: JSON.stringify({ model: "gpt-4o", messages: [] }),
		});
		const body = await response.text();

		const init = fetchMock.mock.calls[0]?.[1];
		expect(JSON.parse(String(init?.body))).toMatchObject({
			model: "gpt-4o",
			"web-search": true,
		});
		expect(body).toContain("answer");
		expect(body).toContain("- [1] https://source.example");
	});

	it("returns non-SSE responses untouched", async () => {
		const fetchMock = vi.fn(async () => new Response("nope", { status: 400 }));

		const response = await createCitationsFetch(
			undefined,
			fetchMock as unknown as typeof fetch,
		)("https://upstream.example", {});

		expect(response.status).toBe(400);
		expect(await response.text()).toBe("nope");
	});

	it("propagates upstream error payloads as stream errors", async () => {
		const fetchMock = vi.fn(async () =>
			createSSEResponse(['{"error":{"message":"bad upstream"}}\n']),
		);

		const response = await createCitationsFetch(
			undefined,
			fetchMock as unknown as typeof fetch,
		)("https://upstream.example", {});

		await expect(response.text()).rejects.toThrow("bad upstream");
	});
});

describe("ClaudeCodeProcessor", () => {
	it("parses a split Anthropic text stream and emits one [DONE]", () => {
		const processor = new ClaudeCodeProcessor();
		const raw = [
			claudeEvent({ type: "message_start", message: { id: "m1", role: "assistant" } }),
			claudeEvent({
				type: "content_block_start",
				index: 0,
				content_block: { type: "text" },
			}),
			claudeEvent({
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "Hel" },
			}),
			claudeEvent({
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "lo" },
			}),
			claudeEvent({ type: "content_block_stop", index: 0 }),
			claudeEvent({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
			"data: [DONE]\n\n",
		].join("");

		let output = "";
		for (let index = 0; index < raw.length; index += 17) {
			output += processor.processSSEChunk(raw.slice(index, index + 17));
		}
		output += processor.flushBuffer();

		expect(output).toContain('"type":"start"');
		expect(output).toContain('"type":"text-start","id":"text-0"');
		expect(output).toContain('"delta":"Hel"');
		expect(output).toContain('"delta":"lo"');
		expect(output).toContain('"type":"text-end","id":"text-0"');
		expect(output).toContain('"type":"finish"');
		expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
	});

	it("maps thinking blocks to reasoning events", () => {
		const processor = new ClaudeCodeProcessor("pre-generated");
		const output = [
			claudeEvent({
				type: "content_block_start",
				index: 0,
				content_block: { type: "thinking", thinking: "plan" },
			}),
			claudeEvent({
				type: "content_block_delta",
				index: 0,
				delta: { type: "thinking_delta", thinking: " more" },
			}),
			claudeEvent({ type: "content_block_stop", index: 0 }),
		].join("");

		const result = processor.processSSEChunk(output);

		expect(result).toContain('"type":"reasoning-start"');
		expect(result).toContain('"type":"reasoning-delta"');
		expect(result).toContain('"delta":"plan"');
		expect(result).toContain('"type":"reasoning-end"');
	});

	it("accumulates tool input across chunks", () => {
		const processor = new ClaudeCodeProcessor("pre-generated");
		const output = [
			claudeEvent({
				type: "content_block_start",
				index: 0,
				content_block: { type: "tool_use", id: "call-1", name: "Write" },
			}),
			claudeEvent({
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: '{"pa' },
			}),
			claudeEvent({
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: 'th":"x"}' },
			}),
			claudeEvent({ type: "content_block_stop", index: 0 }),
		].join("");

		const result = processor.processSSEChunk(output);

		expect(result).toContain('"type":"tool-input-start"');
		expect(result).toContain('"type":"tool-input-delta"');
		expect(result).toContain('"type":"tool-input-available"');
		expect(result).toContain('"input":{"path":"x"}');
	});

	it("converts OpenAI-compatible deploy chunks", () => {
		const processor = new ClaudeCodeProcessor("pre-generated");
		const raw = [
			sseTextEvent({
				id: "chat-1",
				object: "chat.completion.chunk",
				choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
			}),
			sseTextEvent({
				id: "chat-1",
				object: "chat.completion.chunk",
				choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }],
			}),
			sseTextEvent({
				id: "chat-1",
				object: "chat.completion.chunk",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			}),
		].join("");

		const result = processor.processSSEChunk(raw);

		expect(result).toContain('"type":"text-start"');
		expect(result).toContain('"type":"text-delta"');
		expect(result).toContain('"delta":"hello"');
		expect(result).toContain('"type":"finish"');
	});

	it("converts upstream error payloads into error events", () => {
		const processor = new ClaudeCodeProcessor("pre-generated");
		const result = processor.processSSEChunk(
			sseTextEvent({ error: { message: "deploy failed" } }),
		);

		expect(result).toContain('"type":"error"');
		expect(result).toContain("deploy failed");
		expect(result).toContain('"type":"finish"');
	});

	it("ignores malformed and null payloads", () => {
		const processor = new ClaudeCodeProcessor("pre-generated");
		expect(() => processor.processSSEChunk("data: not-json\n\n")).not.toThrow();
		expect(() => processor.processSSEChunk("data: null\n\n")).not.toThrow();
		expect(processor.processSSEChunk("data: not-json\n\n")).toBe("");
	});

	it("handles a plain-text SSE error event", () => {
		const processor = new ClaudeCodeProcessor("pre-generated");
		const result = processor.processSSEChunk("event: error\ndata: deploy exploded\n\n");

		expect(result).toContain('"type":"error"');
		expect(result).toContain("deploy exploded");
	});

	it("creates a fetch wrapper that transforms SSE and leaves other responses alone", async () => {
		const sseFetch = vi.fn(async () =>
			createSSEResponse([
				claudeEvent({
					type: "content_block_start",
					index: 0,
					content_block: { type: "text" },
				}),
				claudeEvent({
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "hey" },
				}),
				claudeEvent({ type: "content_block_stop", index: 0 }),
				"data: [DONE]\n\n",
			]),
		);

		const response = await createClaudeCodeFetch("msg-1", sseFetch as unknown as typeof fetch)(
			"https://upstream.example",
			{},
		);
		const body = await readStreamText(response.body as ReadableStream<Uint8Array>);

		expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
		expect(body).toContain('"delta":"hey"');
		expect(body.match(/data: \[DONE\]/g)).toHaveLength(1);

		const plainFetch = vi.fn(async () => new Response("plain", { status: 500 }));
		const plain = await createClaudeCodeFetch(undefined, plainFetch as unknown as typeof fetch)(
			"https://upstream.example",
			{},
		);
		expect(plain.status).toBe(500);
		expect(await plain.text()).toBe("plain");
	});
});
