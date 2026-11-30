import { createLogger } from "@shared/logger";

const logger = createLogger("server");

const COMPLETE_THINKING_BLOCK = /<(think|thinking|reason|reasoning)>[\s\S]*?<\/\1>/gi;
const UNCLOSED_THINKING_BLOCK_BEFORE_JSON = /^<(think|thinking|reason|reasoning)>[\s\S]*?(?=\{)/i;
const UNCLOSED_THINKING_BLOCK = /^<(think|thinking|reason|reasoning)>[\s\S]*/i;

/**
 * Remove model reasoning tags from a response. Handles closed blocks as well as
 * the unclosed forms produced when a model is cut off mid-thinking.
 */
export function stripThinkingBlocks(text: string): string {
	let result = text.trim();
	result = result.replace(COMPLETE_THINKING_BLOCK, "");
	result = result.replace(UNCLOSED_THINKING_BLOCK_BEFORE_JSON, "");
	result = result.replace(UNCLOSED_THINKING_BLOCK, "");
	return result.trim();
}

/**
 * Strip a surrounding (or broken) Markdown code fence.
 * Handles ```json, generic ```, and malformed responses with only one fence.
 */
export function stripMarkdownCodeFence(text: string): string {
	let result = text.trim();
	if (!result.includes("```")) {
		return result;
	}

	const fenced = result.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/);
	if (fenced?.[1] !== undefined) {
		return fenced[1].trim();
	}

	result = result
		.replace(/```[a-zA-Z0-9_-]*\n?/g, "")
		.replace(/```/g, "")
		.trim();
	return result;
}

/** Sanitize and parse a JSON response that may be wrapped in reasoning/code fences. */
export function parseLenientJson(text: string): unknown {
	const sanitized = stripMarkdownCodeFence(stripThinkingBlocks(text));
	return JSON.parse(sanitized) as unknown;
}

export interface ContextSummaryParseResult {
	summary: string;
	usedFallback: boolean;
}

/** Parse `{summary: string}` with a raw-text fallback identical to the legacy route. */
export function parseContextSummaryResponse(text: string): ContextSummaryParseResult {
	try {
		const parsed = parseLenientJson(text);
		if (parsed && typeof parsed === "object" && "summary" in parsed) {
			const summary = (parsed as { summary?: unknown }).summary;
			if (typeof summary === "string") {
				return { summary, usedFallback: false };
			}
		}
	} catch {
		// Fall through to the legacy raw-text fallback.
	}

	logger.warn("Failed to parse context summary JSON response, using fallback");
	const fallback = stripThinkingBlocks(text).slice(0, 500);
	return { summary: fallback, usedFallback: true };
}

/**
 * Validate the suggestions array. Returns null when the shape is invalid.
 * Non-string entries are dropped; the result is capped to `count`.
 */
export function parseSuggestionsResponse(value: unknown, count: number): string[] | null {
	if (!Array.isArray(value)) {
		return null;
	}

	const suggestions = value.filter((item): item is string => typeof item === "string");
	return suggestions.slice(0, count);
}

export interface DecomposedTask {
	id: string;
	content: string;
	acceptance_criteria?: string;
	dependencies?: string[];
}

/** Validate a task-decomposition payload; an invalid shape yields an empty list. */
export function parseTaskDecompositionResponse(value: unknown): DecomposedTask[] {
	if (!value || typeof value !== "object" || !("tasks" in value)) {
		return [];
	}

	const tasks = (value as { tasks?: unknown }).tasks;
	if (!Array.isArray(tasks)) {
		return [];
	}

	return tasks.flatMap((task): DecomposedTask[] => {
		if (!task || typeof task !== "object") {
			return [];
		}

		const candidate = task as {
			id?: unknown;
			content?: unknown;
			acceptance_criteria?: unknown;
			dependencies?: unknown;
		};
		if (typeof candidate.content !== "string") {
			return [];
		}

		return [
			{
				id: typeof candidate.id === "string" ? candidate.id : "",
				content: candidate.content,
				...(typeof candidate.acceptance_criteria === "string"
					? { acceptance_criteria: candidate.acceptance_criteria }
					: {}),
				...(Array.isArray(candidate.dependencies)
					? {
							dependencies: candidate.dependencies.filter(
								(item): item is string => typeof item === "string",
							),
						}
					: {}),
			},
		];
	});
}
