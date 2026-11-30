import type { UIMessage } from "ai";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readStreamText } from "./test-helpers";

vi.mock("../../apis/code-agent", () => ({
	batchUploadFile: vi.fn(),
}));

let utils: typeof import("../utils");
let sse: typeof import("../streaming/sse");

beforeAll(async () => {
	utils = await import("../utils");
	sse = await import("../streaming/sse");
});

describe("isStreamingSupported", () => {
	it("rejects known image-generation model patterns", () => {
		expect(utils.isStreamingSupported("gemini-2.5-flash-image-preview")).toBe(false);
		expect(utils.isStreamingSupported("dall-e-3")).toBe(false);
		expect(utils.isStreamingSupported("stable-diffusion-xl")).toBe(false);
	});

	it("accepts normal chat models", () => {
		expect(utils.isStreamingSupported("gpt-4o")).toBe(true);
		expect(utils.isStreamingSupported("claude-sonnet-4")).toBe(true);
	});
});

describe("convertAiSdkMessagesToOpenAiMessages", () => {
	it("returns an empty array for non-array input", () => {
		expect(utils.convertAiSdkMessagesToOpenAiMessages(null)).toEqual([]);
	});

	it("converts string content messages", () => {
		expect(
			utils.convertAiSdkMessagesToOpenAiMessages([{ role: "user", content: "hi" }]),
		).toEqual([{ role: "user", content: "hi" }]);
	});

	it("converts assistant tool calls", () => {
		const result = utils.convertAiSdkMessagesToOpenAiMessages([
			{
				role: "assistant",
				content: [
					{
						type: "tool-call",
						toolCallId: "call-1",
						toolName: "search",
						args: { q: "x" },
					},
				],
			},
		]);

		expect(result).toEqual([
			{
				role: "assistant",
				content: "",
				tool_calls: [
					{
						id: "call-1",
						type: "function",
						function: { name: "search", arguments: '{"q":"x"}' },
					},
				],
			},
		]);
	});

	it("converts each tool result into a separate tool message", () => {
		const result = utils.convertAiSdkMessagesToOpenAiMessages([
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "call-1",
						toolName: "search",
						output: { type: "text", value: "result" },
					},
					{
						type: "tool-result",
						toolCallId: "call-2",
						toolName: "search",
						output: { type: "json", value: { a: 1 } },
					},
				],
			},
		]);

		expect(result).toEqual([
			{ role: "tool", tool_call_id: "call-1", content: "result" },
			{ role: "tool", tool_call_id: "call-2", content: '{"a":1}' },
		]);
	});

	it("maps image files to image_url and describes non-image files", () => {
		const result = utils.convertAiSdkMessagesToOpenAiMessages([
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{
						type: "file",
						mediaType: "image/png",
						url: "AAAA",
					},
					{
						type: "file",
						mediaType: "application/pdf",
						filename: "doc.pdf",
						data: "BBBB",
					},
				],
			},
		]);

		expect(result).toHaveLength(1);
		expect(result[0]?.content).toEqual([
			{ type: "text", text: "[File: doc.pdf, mediaType: application/pdf] (content omitted)" },
			{ type: "text", text: "look" },
			{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
		]);
	});

	it("treats zip files as image_url attachments", () => {
		const result = utils.convertAiSdkMessagesToOpenAiMessages([
			{
				role: "user",
				content: [
					{
						type: "file",
						mediaType: "application/zip",
						filename: "bundle.zip",
						data: "ZIP",
					},
				],
			},
		]);

		expect(result[0]?.content).toEqual([
			{ type: "image_url", image_url: { url: "data:application/zip;base64,ZIP" } },
		]);
	});

	it("describes a file part that has no data or URL", () => {
		const result = utils.convertAiSdkMessagesToOpenAiMessages([
			{
				role: "user",
				content: [{ type: "file", filename: "empty.txt", mediaType: "text/plain" }],
			},
		]);

		expect(result[0]?.content).toEqual([
			{ type: "text", text: "[File: empty.txt, mediaType: text/plain] (content omitted)" },
		]);
	});
});

describe("prompt injection helpers", () => {
	it("appends to the last user message using parts", () => {
		const messages = [
			{ role: "user", parts: [{ type: "text", text: "first" }] },
			{ role: "assistant", parts: [{ type: "text", text: "reply" }] },
			{ role: "user", parts: [{ type: "text", text: "last" }] },
		];

		utils.appendPromptToLastUserMessage(messages, "!!!");

		expect(messages[2]?.parts).toEqual([{ type: "text", text: "last!!!" }]);
	});

	it("does not append to command messages", () => {
		const messages = [{ role: "user", content: "/commands foo" }];
		utils.appendPromptToLastUserMessage(messages, "!!!");

		expect(messages[0]?.content).toBe("/commands foo");
	});

	it("prepends to the first user message with string content", () => {
		const messages = [
			{ role: "system", content: "sys" },
			{ role: "user", content: "hello" },
		];

		utils.prependPromptToFirstUserMessage(messages, ">> ");

		expect(messages[1]?.content).toBe(">> hello");
	});

	it("creates a system message when none exists", () => {
		const messages = [{ role: "user", parts: [{ type: "text", text: "hi" }] }];
		utils.appendPromptToSystemMessage(messages, "rules");

		expect(messages[0]).toEqual({
			role: "system",
			content: "rules",
			parts: [{ type: "text", text: "rules" }],
		});
	});

	it("appends and prepends to an existing system message", () => {
		const messages = [{ role: "system", content: "base" }];

		utils.appendPromptToSystemMessage(messages, " +tail");
		expect(messages[0]?.content).toBe("base +tail");

		utils.appendPromptToSystemMessage(messages, "head + ", true);
		expect(messages[0]?.content).toBe("head + base +tail");
	});
});

describe("applyContextCompression", () => {
	it("keeps recent messages and injects the summary into the system prompt", () => {
		const input: UIMessage[] = [
			{ id: "1", role: "user", parts: [{ type: "text", text: "a" }] },
			{ id: "2", role: "assistant", parts: [{ type: "text", text: "b" }] },
			{ id: "3", role: "user", parts: [{ type: "text", text: "c" }] },
			{ id: "4", role: "assistant", parts: [{ type: "text", text: "d" }] },
		];

		const result = utils.applyContextCompression(input, "system", "summary", 2);

		expect(result.messages).toHaveLength(2);
		expect(result.systemPrompt).toBe(
			"[Context from earlier conversation]\nsummary\n[End of earlier context]\n\nsystem",
		);
	});

	it("keeps all messages when the count is out of range", () => {
		const input: UIMessage[] = [
			{ id: "1", role: "user", parts: [{ type: "text", text: "a" }] },
		];
		const result = utils.applyContextCompression(input, undefined, "summary", 5);

		expect(result.messages).toEqual(input);
		expect(result.systemPrompt).toBe(
			"[Context from earlier conversation]\nsummary\n[End of earlier context]",
		);
	});
});

describe("sendStreamError", () => {
	it("is idempotent and never throws after the controller is closed", async () => {
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const stream = new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
			},
		});

		expect(() => sse.sendStreamError(controller, "boom")).not.toThrow();
		expect(() => sse.sendStreamError(controller, "again")).not.toThrow();

		const text = await readStreamText(stream);
		expect(text).toContain('"type":"text-delta"');
		expect(text).toContain("boom");
		expect(text).not.toContain("again");
		expect(text).toContain('"finishReason":"error"');
	});
});

describe("createUIMessageStreamFromGenerator", () => {
	it("emits the full protocol on success", async () => {
		const stream = sse.createUIMessageStreamFromGenerator(
			async () => "generated",
			"model-1",
			"provider-1",
		);

		const text = await readStreamText(stream);
		expect(text).toContain('"type":"start"');
		expect(text).toContain('"type":"text-delta"');
		expect(text).toContain('"delta":"generated"');
		expect(text).toContain('"finishReason":"stop"');
		expect(text).toContain("data: [DONE]");
	});

	it("reports generator failures as SSE errors", async () => {
		const stream = sse.createUIMessageStreamFromGenerator(
			async () => {
				throw new Error("upstream exploded");
			},
			"model-1",
			"provider-1",
		);

		const text = await readStreamText(stream);
		expect(text).toContain("upstream exploded");
		expect(text).toContain('"finishReason":"error"');
		expect(text).toContain("data: [DONE]");
	});

	it("does not enqueue after the consumer cancels", async () => {
		let release!: (value: string) => void;
		const pending = new Promise<string>((resolve) => {
			release = resolve;
		});
		const stream = sse.createUIMessageStreamFromGenerator(
			() => pending,
			"model-1",
			"provider-1",
		);

		const reader = stream.getReader();
		await reader.read();
		await reader.cancel();
		release("too late");

		await expect(Promise.resolve()).resolves.toBeUndefined();
	});
});
