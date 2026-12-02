import type { LanguageModel } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dedupeOverlap, generateTextWithContinuation } from "../streaming/continuation";

const generateTextMock = vi.hoisted(() => vi.fn());

vi.mock("ai", () => ({
	generateText: generateTextMock,
}));

const model = { modelId: "test-model" } as unknown as LanguageModel;

function mockResult(text: string, finishReason: string) {
	return { text, finishReason };
}

describe("dedupeOverlap", () => {
	it("returns the next text when there is no overlap", () => {
		expect(dedupeOverlap("hello", "world")).toBe("world");
	});

	it("removes a partial suffix/prefix overlap", () => {
		expect(dedupeOverlap("hello world", "world!!!")).toBe("!!!");
	});

	it("handles empty previous text", () => {
		expect(dedupeOverlap("", "continuation")).toBe("continuation");
	});

	it("returns empty when next is fully contained in the previous tail", () => {
		expect(dedupeOverlap("abcdef", "def")).toBe("");
	});

	it("only considers overlaps up to 200 characters", () => {
		const shared = "x".repeat(201);
		// Only 200 characters may be trimmed, leaving one character behind.
		expect(dedupeOverlap(`prefix${shared}`, shared)).toBe("x");
	});
});

describe("generateTextWithContinuation", () => {
	beforeEach(() => {
		generateTextMock.mockReset();
	});

	it("returns immediately when the model is not truncated", async () => {
		generateTextMock.mockResolvedValueOnce(mockResult("complete", "stop"));

		const result = await generateTextWithContinuation({ model, prompt: "hi" });

		expect(result).toEqual({ text: "complete", truncated: false });
		expect(generateTextMock).toHaveBeenCalledTimes(1);
	});

	it("continues and deduplicates the overlapping suffix", async () => {
		generateTextMock
			.mockResolvedValueOnce(mockResult("Hello wor", "length"))
			.mockResolvedValueOnce(mockResult("world!", "stop"));

		const result = await generateTextWithContinuation({ model, prompt: "hi" });

		expect(result).toEqual({ text: "Hello world!", truncated: false });
		expect(generateTextMock).toHaveBeenCalledTimes(2);

		const secondCall = generateTextMock.mock.calls[1]?.[0] as {
			messages: Array<{ role: string; content: string }>;
		};
		expect(secondCall.messages).toEqual([
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "Hello wor" },
			{
				role: "user",
				content:
					"Your previous output was cut off by the length limit. Continue exactly where you stopped. Do not repeat any previously generated text.",
			},
		]);
	});

	it("stops when a round produces no text (thinking exhausted the quota)", async () => {
		generateTextMock.mockResolvedValueOnce(mockResult("", "length"));

		const result = await generateTextWithContinuation({ model, prompt: "hi" });

		expect(result).toEqual({ text: "", truncated: true });
		expect(generateTextMock).toHaveBeenCalledTimes(1);
	});

	it("returns truncated after the maximum number of continuation rounds", async () => {
		generateTextMock
			.mockResolvedValueOnce(mockResult("abc", "length"))
			.mockResolvedValueOnce(mockResult("cdef", "length"));

		const result = await generateTextWithContinuation({ model, prompt: "hi" }, 1);

		expect(generateTextMock).toHaveBeenCalledTimes(2);
		expect(result).toEqual({ text: "abcdef", truncated: true });
	});

	it("deduplicates the final truncated round as well", async () => {
		generateTextMock.mockResolvedValueOnce(mockResult("abc", "length"));

		const result = await generateTextWithContinuation({ model, prompt: "hi" }, 0);

		expect(result).toEqual({ text: "abc", truncated: true });
	});

	it("passes explicit messages through instead of building a prompt message", async () => {
		generateTextMock.mockResolvedValueOnce(mockResult("ok", "stop"));

		await generateTextWithContinuation({
			model,
			messages: [{ role: "user", content: "from messages" }],
		});

		expect(generateTextMock.mock.calls[0]?.[0]).toMatchObject({
			messages: [{ role: "user", content: "from messages" }],
		});
	});
});
