import { generateText, type LanguageModel, type ModelMessage } from "ai";

/**
 * Trim the duplicated overlap between the already generated text and the next
 * continuation. Models sometimes repeat the tail of the previous answer when
 * asked to continue; only an exact suffix/prefix overlap of up to 200
 * characters is removed.
 */
export function dedupeOverlap(prev: string, next: string): string {
	const max = Math.min(prev.length, next.length, 200);
	for (let len = max; len > 0; len--) {
		if (prev.endsWith(next.slice(0, len))) {
			return next.slice(len);
		}
	}
	return next;
}

export interface ContinuationOptions {
	model: LanguageModel;
	prompt?: string;
	messages?: ModelMessage[];
	maxOutputTokens?: number;
}

export interface ContinuationResult {
	text: string;
	truncated: boolean;
}

const CONTINUE_PROMPT =
	"Your previous output was cut off by the length limit. Continue exactly where you stopped. Do not repeat any previously generated text.";

/**
 * Generate text and automatically continue when the upstream stops because of
 * `max_tokens`.
 *
 * `maxRounds` is the maximum number of additional continuation requests. The
 * default (3) therefore allows up to four model calls in total. If a round
 * returns no text (for example, thinking blocks consume the whole budget) or
 * the final round is still truncated, `truncated` is reported to the caller.
 */
export async function generateTextWithContinuation(
	options: ContinuationOptions,
	maxRounds = 3,
): Promise<ContinuationResult> {
	const { prompt, messages, ...rest } = options;
	let history: ModelMessage[] = messages ?? [{ role: "user", content: prompt ?? "" }];
	let fullText = "";

	for (let round = 0; ; round++) {
		const result = await generateText({ ...rest, messages: history });
		const isTruncated = result.finishReason === "length";
		// Every continuation round may repeat the tail of the accumulated text,
		// regardless of why the model stopped. Only dedupe from round 2 onward.
		const nextText = fullText ? dedupeOverlap(fullText, result.text) : result.text;

		if (!isTruncated || round === maxRounds) {
			return { text: fullText + nextText, truncated: isTruncated };
		}

		fullText += nextText;
		if (!result.text) {
			// No effective output this round (e.g. a thinking block consumed the
			// entire quota). Polling again cannot make progress.
			return { text: fullText, truncated: true };
		}

		history = [
			...history,
			{ role: "assistant", content: fullText },
			{ role: "user", content: CONTINUE_PROMPT },
		];
	}
}
