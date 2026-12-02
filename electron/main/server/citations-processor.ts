import { createLogger } from "@shared/logger";

const logger = createLogger("server");

interface SSEData {
	choices?: Array<{
		delta?: {
			content?: string;
		};
		finish_reason?: string;
	}>;
	citations?: string[];
}

interface DeltaContent {
	content?: string;
}

interface Choice {
	delta?: DeltaContent;
	finish_reason?: string;
}

/**
 * Create a fetch wrapper that:
 * 1. appends 302.AI provider options to the request body, and
 * 2. converts upstream citations into Markdown appended to the final delta.
 */
export function createCitationsFetch(
	providerOptions?: Record<string, boolean | string>,
	customFetch: typeof fetch = fetch,
): typeof fetch {
	return async (url, options) => {
		const requestOptions: RequestInit = { ...options };

		if (requestOptions.body && providerOptions && Object.keys(providerOptions).length > 0) {
			try {
				let bodyText: string;

				if (typeof requestOptions.body === "string") {
					bodyText = requestOptions.body;
				} else {
					// Consume the stream/bytes and replace them with the modified body.
					bodyText = await new Response(requestOptions.body as BodyInit).text();
				}

				const bodyJson = JSON.parse(bodyText) as Record<string, unknown>;
				Object.assign(bodyJson, providerOptions);

				logger.info(
					"[302.AI] Adding provider options to request:",
					Object.keys(providerOptions),
				);

				requestOptions.body = JSON.stringify(bodyJson);
			} catch (error) {
				logger.error("[302.AI] Failed to modify request body:", error);
			}
		}

		const response = await customFetch(url, requestOptions);
		return interceptSSEResponse(response, new CitationsProcessor());
	};
}

/**
 * Intercept an SSE response and run it through a citations processor.
 *
 * The pump is fully guarded: client disconnects cancel the upstream reader,
 * upstream errors are surfaced via `controller.error`, and the controller is
 * closed exactly once.
 */
export function interceptSSEResponse(response: Response, processor: CitationsProcessor): Response {
	const contentType = response.headers.get("content-type");
	const originalStream = response.body;

	if (!contentType?.includes("text/event-stream") || !originalStream) {
		return response;
	}

	const reader = originalStream.getReader();
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let cancelled = false;
	let closed = false;

	const closeOnce = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
		if (closed) {
			return;
		}
		closed = true;
		try {
			controller.close();
		} catch {
			// Already closed by the runtime.
		}
	};

	const interceptedStream = new ReadableStream<Uint8Array>({
		async start(controller) {
			try {
				while (!cancelled) {
					const { done, value } = await reader.read();

					if (done) {
						const finalChunk = processor.flushBuffer();
						if (finalChunk && !cancelled) {
							try {
								controller.enqueue(encoder.encode(finalChunk));
							} catch {
								cancelled = true;
							}
						}
						break;
					}

					const chunk = decoder.decode(value, { stream: true });
					const processedChunk = processor.processSSEChunk(chunk);
					if (processedChunk && !cancelled) {
						try {
							controller.enqueue(encoder.encode(processedChunk));
						} catch {
							cancelled = true;
							break;
						}
					}
				}
			} catch (error) {
				if (!cancelled) {
					logger.error("[CitationsProcessor] Error processing chunk:", error);
					closed = true;
					try {
						controller.error(error);
					} catch {
						// Controller already closed.
					}
				}
			} finally {
				if (!cancelled) {
					closeOnce(controller);
				}
			}
		},
		cancel() {
			cancelled = true;
			void reader.cancel().catch(() => undefined);
		},
	});

	return new Response(interceptedStream, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

class CitationsProcessor {
	private citations: string[] = [];
	private citationSet = new Set<string>();
	private hasAddedCitations = false;
	private buffer = "";

	processSSEChunk(chunk: string): string {
		this.buffer += chunk;

		const lines = this.buffer.split("\n");
		const processedLines: string[] = [];
		const hasIncompleteLastLine = !this.buffer.endsWith("\n");
		const linesToProcess = hasIncompleteLastLine ? lines.slice(0, -1) : lines;

		this.buffer = hasIncompleteLastLine ? (lines.at(-1) ?? "") : "";

		for (const line of linesToProcess) {
			processedLines.push(this.processLine(line));
		}

		return processedLines.length > 0 ? `${processedLines.join("\n")}\n` : "";
	}

	private processLine(rawLine: string): string {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

		if (!line.startsWith("data: ")) {
			try {
				const data = JSON.parse(line) as { error?: { message?: string } };
				if (data?.error) {
					throw new Error(data.error.message || "Upstream stream error");
				}
			} catch (error) {
				if (error instanceof SyntaxError) {
					return line;
				}
				throw error;
			}
			return line;
		}

		const jsonStr = line.substring(6);

		if (this.isDoneMessage(jsonStr)) {
			return line;
		}

		try {
			const data = JSON.parse(jsonStr) as SSEData;
			this.extractCitations(data);
			this.addCitationsIfNeeded(data);
			return `data: ${JSON.stringify(data)}`;
		} catch {
			return line;
		}
	}

	private isDoneMessage(jsonStr: string): boolean {
		return jsonStr.trim() === "[DONE]";
	}

	private extractCitations(data: SSEData): void {
		const citations = data.citations;
		if (!Array.isArray(citations)) {
			return;
		}

		for (const citation of citations) {
			if (typeof citation !== "string" || citation.trim() === "") {
				continue;
			}
			if (this.citationSet.has(citation)) {
				continue;
			}
			this.citationSet.add(citation);
			this.citations.push(citation);
		}
	}

	private addCitationsIfNeeded(data: SSEData): void {
		const choice = this.getFirstChoice(data);

		if (!this.shouldAddCitations(choice)) {
			return;
		}

		const delta = choice?.delta;
		const existingContent = delta?.content || "";
		const citationsText = this.formatCitations();

		if (choice && delta) {
			delta.content = existingContent + citationsText;
			this.hasAddedCitations = true;
		} else if (choice) {
			choice.delta = { content: citationsText };
			this.hasAddedCitations = true;
		}
	}

	private shouldAddCitations(choice: Choice | undefined): boolean {
		if (!choice) return false;

		return (
			choice.finish_reason === "stop" && this.citations.length > 0 && !this.hasAddedCitations
		);
	}

	private getFirstChoice(data: SSEData): Choice | undefined {
		const choices = data.choices;
		return choices && choices.length > 0 ? choices[0] : undefined;
	}

	private formatCitations(): string {
		if (this.citations.length === 0) {
			return "";
		}

		const citationLines = this.citations.map(
			(citation, index) => `- [${index + 1}] ${citation}`,
		);

		return `\n\n${citationLines.join("\n")}\n`;
	}

	flushBuffer(): string {
		if (this.buffer.trim() === "") {
			this.buffer = "";
			return "";
		}

		const finalLine = this.processLine(this.buffer);
		this.buffer = "";
		return `${finalLine}\n`;
	}
}

export { CitationsProcessor };
