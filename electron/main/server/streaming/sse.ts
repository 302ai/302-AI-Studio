import { createLogger } from "@shared/logger";

const logger = createLogger("server");

type ByteController = ReadableStreamDefaultController<Uint8Array>;

/**
 * Tracks controllers that were closed (by us or because the client went away).
 * A WeakMap keeps this state without retaining controllers after a request ends.
 */
const closedControllers = new WeakMap<ByteController, boolean>();

function isControllerClosed(controller: ByteController): boolean {
	return closedControllers.get(controller) === true;
}

function markClosed(controller: ByteController): void {
	closedControllers.set(controller, true);
}

/** Safely encode and enqueue a raw chunk. Returns false when the stream is gone. */
export function safeEnqueue(
	controller: ByteController,
	chunk: string,
	encoder: TextEncoder = new TextEncoder(),
): boolean {
	if (isControllerClosed(controller)) {
		return false;
	}

	try {
		controller.enqueue(encoder.encode(chunk));
		return true;
	} catch {
		// The client disconnected or the controller was closed by the runtime.
		markClosed(controller);
		return false;
	}
}

/** Safely enqueue an already encoded byte chunk. */
export function safeEnqueueBytes(controller: ByteController, chunk: Uint8Array): boolean {
	if (isControllerClosed(controller)) {
		return false;
	}

	try {
		controller.enqueue(chunk);
		return true;
	} catch {
		markClosed(controller);
		return false;
	}
}

/**
 * Close the controller at most once. Repeated calls and calls after a client
 * disconnect are no-ops, which prevents "Controller is already closed" errors.
 */
export function safeClose(controller: ByteController): void {
	if (isControllerClosed(controller)) {
		return;
	}
	markClosed(controller);

	try {
		controller.close();
	} catch {
		// Already closed by the runtime.
	}
}

/**
 * Send an error message through an SSE stream and close it.
 *
 * The function is idempotent: calling it twice, or after the client has already
 * disconnected, is safe and never throws.
 */
export function sendStreamError(controller: ByteController, errorMessage: string): void {
	if (isControllerClosed(controller)) {
		return;
	}

	const errorId = `error-${Date.now()}`;
	const events = [
		`data: ${JSON.stringify({ type: "text-start", id: errorId })}\n\n`,
		`data: ${JSON.stringify({
			type: "text-delta",
			id: errorId,
			delta: `**Error**: ${errorMessage}`,
		})}\n\n`,
		`data: ${JSON.stringify({ type: "text-end", id: errorId })}\n\n`,
		`data: ${JSON.stringify({ type: "finish", finishReason: "error" })}\n\n`,
	];

	for (const event of events) {
		if (!safeEnqueue(controller, event)) {
			return;
		}
	}

	safeClose(controller);
}

export interface StreamWriter {
	write(chunk: string): boolean;
	writeBytes(chunk: Uint8Array): boolean;
	close(): void;
	error(message: string): void;
	readonly closed: boolean;
}

/**
 * Idempotent writer used by long-lived manual streams (for example the
 * 302.AI code agent route).
 */
export function createStreamWriter(controller: ByteController): StreamWriter {
	const encoder = new TextEncoder();

	return {
		write(chunk: string): boolean {
			return safeEnqueue(controller, chunk, encoder);
		},
		writeBytes(chunk: Uint8Array): boolean {
			return safeEnqueueBytes(controller, chunk);
		},
		close(): void {
			safeClose(controller);
		},
		error(message: string): void {
			sendStreamError(controller, message);
		},
		get closed(): boolean {
			return isControllerClosed(controller);
		},
	};
}

export interface GeneratorStreamOptions {
	/** Abort signal used to stop emitting once the caller is no longer interested. */
	signal?: AbortSignal;
}

/**
 * Convert a non-streaming response to the AI SDK UI message stream format.
 *
 * A `start` event is emitted immediately so the UI can show an optimistic
 * placeholder while the content generator runs. Every enqueue/close is guarded
 * and the returned stream implements `cancel()` so a client disconnect stops
 * further work safely.
 */
export function createUIMessageStreamFromGenerator(
	contentGenerator: () => Promise<string>,
	model: string,
	provider: string,
	options: GeneratorStreamOptions = {},
): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	let cancelled = false;

	return new ReadableStream<Uint8Array>({
		async start(controller) {
			const emit = (event: unknown): boolean => {
				if (cancelled || options.signal?.aborted) {
					return false;
				}
				return safeEnqueue(controller, `data: ${JSON.stringify(event)}\n\n`, encoder);
			};

			const messageMetadata = {
				model,
				provider,
				createdAt: new Date().toISOString(),
			};

			// 1. Immediate start event for optimistic UI updates.
			if (!emit({ type: "start", messageMetadata })) {
				safeClose(controller);
				return;
			}
			logger.info(
				`[createUIMessageStreamFromGenerator] Sent immediate start event for model ${model}`,
			);

			try {
				const content = await contentGenerator();
				const textId = `text-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

				if (!emit({ type: "start-step" })) {
					return;
				}
				if (!emit({ type: "text-start", id: textId })) {
					return;
				}
				if (!emit({ type: "text-delta", id: textId, delta: content })) {
					return;
				}
				if (!emit({ type: "text-end", id: textId })) {
					return;
				}
				if (!emit({ type: "finish-step" })) {
					return;
				}
				if (!emit({ type: "message-metadata", messageMetadata })) {
					return;
				}
				if (
					!emit({
						type: "finish",
						finishReason: "stop",
						messageMetadata,
					})
				) {
					return;
				}

				safeEnqueue(controller, "data: [DONE]\n\n", encoder);
			} catch (error) {
				logger.error(
					`[createUIMessageStreamFromGenerator] Error for model ${model}:`,
					error,
				);

				const errorId = `error-${Date.now()}`;
				const errorMessage = error instanceof Error ? error.message : "Unknown error";

				if (!emit({ type: "start-step" })) {
					return;
				}
				if (!emit({ type: "text-start", id: errorId })) {
					return;
				}
				if (
					!emit({
						type: "text-delta",
						id: errorId,
						delta: `**Error**: ${errorMessage}`,
					})
				) {
					return;
				}
				if (!emit({ type: "text-end", id: errorId })) {
					return;
				}
				if (!emit({ type: "finish-step" })) {
					return;
				}
				if (
					!emit({
						type: "finish",
						finishReason: "error",
						messageMetadata,
					})
				) {
					return;
				}
				safeEnqueue(controller, "data: [DONE]\n\n", encoder);
			} finally {
				if (!cancelled) {
					safeClose(controller);
				}
			}
		},
		cancel() {
			cancelled = true;
		},
	});
}
