import type { ChatMessage, ResultMetadata } from "$lib/types/chat";
import { createLogger } from "@shared/logger";
import type { HttpChatTransportInitOptions } from "ai";
import { DefaultChatTransport } from "ai";

const logger = createLogger("chat");

// Debug mode for transport layer logging (TRANS-01, TRANS-02, TRANS-03)
const DEBUG_TRANSPORT = import.meta.env.DEV;

export type CapturedResultMetadata = ResultMetadata & { deployError?: string };

/**
 * Result metadata is scoped by thread to avoid concurrent streams overwriting
 * each other. `pendingResultMetadata` is kept as the latest value for backward
 * compatibility with older callers.
 */
const pendingMetadataByThread = new Map<string, CapturedResultMetadata>();
export let pendingResultMetadata: CapturedResultMetadata | null = null;

function requestThreadKey(init?: RequestInit): string {
	if (!init?.body || typeof init.body !== "string") {
		return "default";
	}

	try {
		const body = JSON.parse(init.body) as { threadId?: unknown; id?: unknown };
		if (typeof body.threadId === "string" && body.threadId) {
			return body.threadId;
		}
		if (typeof body.id === "string" && body.id) {
			return body.id;
		}
	} catch {
		// Non-JSON bodies are not local chat requests.
	}

	return "default";
}

export function clearPendingResultMetadata(threadId?: string): void {
	if (threadId) {
		pendingMetadataByThread.delete(threadId);
	} else {
		pendingMetadataByThread.clear();
	}
	pendingResultMetadata = null;
}

/**
 * Consume the metadata captured for a thread. Returns null when the stream did
 * not emit any result metadata.
 */
export function consumePendingResultMetadata(threadId?: string): CapturedResultMetadata | null {
	const value = threadId
		? pendingMetadataByThread.get(threadId)
		: (pendingResultMetadata ?? undefined);

	if (threadId) {
		pendingMetadataByThread.delete(threadId);
	}
	if (value && pendingResultMetadata === value) {
		pendingResultMetadata = null;
	}

	return value ?? null;
}

function storeResultMetadata(threadKey: string, value: CapturedResultMetadata): void {
	pendingMetadataByThread.set(threadKey, value);
	pendingResultMetadata = value;
}

function parseDataLine(line: string): unknown {
	const raw = line.replace(/^data:\s?/, "").trim();
	if (!raw || raw === "[DONE]") {
		return undefined;
	}

	try {
		return JSON.parse(raw) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * Wrap a fetch implementation with the local SSE interception used by the chat
 * transport. Exported separately so the full request/stream contract can be
 * tested without constructing an AI SDK Chat instance.
 */
export function createUIStreamInterceptFetch(innerFetch: typeof fetch): typeof fetch {
	return async (input, init) => {
		const response = await innerFetch(input, init);

		if (!response.body) {
			return response;
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		const encoder = new TextEncoder();
		const signal = init?.signal;
		const threadKey = requestThreadKey(init);

		// Drop metadata from a previous turn on the same thread before reading.
		pendingMetadataByThread.delete(threadKey);

		let closed = false;
		let aborted = false;
		let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

		const safeEnqueue = (
			controller: ReadableStreamDefaultController<Uint8Array>,
			text: string,
		): boolean => {
			if (closed || aborted) {
				return false;
			}
			try {
				controller.enqueue(encoder.encode(text));
				return true;
			} catch {
				closed = true;
				return false;
			}
		};

		const safeClose = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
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

		const onAbort = (): void => {
			if (aborted) {
				return;
			}
			aborted = true;
			clearPendingResultMetadata(threadKey);
			logger.info("[DynamicChatTransport] Abort signal received");
			void reader.cancel().catch(() => undefined);
			if (controllerRef) {
				safeClose(controllerRef);
			}
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		const stream = new ReadableStream<Uint8Array>({
			async start(controller) {
				controllerRef = controller;
				let buffer = "";

				try {
					while (!aborted) {
						const { done, value } = await reader.read();
						if (done) {
							if (DEBUG_TRANSPORT) {
								logger.info("[DynamicChatTransport] Stream connection closed");
							}
							buffer += decoder.decode();
							if (buffer) {
								safeEnqueue(controller, buffer);
							}
							break;
						}

						buffer += decoder.decode(value, { stream: true });
						const lines = buffer.split("\n");
						buffer = lines.pop() ?? "";

						for (const rawLine of lines) {
							const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

							if (DEBUG_TRANSPORT && line.includes('"type":"finish"')) {
								logger.info("[DynamicChatTransport] FINISH event received:", {
									timestamp: new Date().toISOString(),
									line: line.substring(0, 200),
								});
							}

							if (line.includes("[DONE]")) {
								if (DEBUG_TRANSPORT) {
									logger.info("[DynamicChatTransport] [DONE] marker received");
								}
								safeEnqueue(controller, `${line}\n`);
								continue;
							}

							if (line.includes('"type":"message-metadata"')) {
								const data = parseDataLine(line) as
									| { type?: unknown; metadata?: unknown }
									| undefined;
								if (data?.type === "message-metadata" && data.metadata) {
									logger.info("[DynamicChatTransport] Captured result metadata");
									storeResultMetadata(
										threadKey,
										data.metadata as CapturedResultMetadata,
									);
									continue;
								}
							}

							if (line.includes('"type":"error"')) {
								const data = parseDataLine(line) as
									| { type?: unknown; errorText?: unknown }
									| undefined;
								if (data?.type === "error" && typeof data.errorText === "string") {
									logger.warn(
										"[DynamicChatTransport] Captured deploy error into metadata:",
										data.errorText.slice(0, 200),
									);
									const current =
										pendingMetadataByThread.get(threadKey) ??
										({} as CapturedResultMetadata);
									current.deployError = data.errorText;
									storeResultMetadata(threadKey, current);
									continue;
								}
							}

							safeEnqueue(controller, `${line}\n`);
						}
					}
				} catch (error) {
					if (!aborted && !closed) {
						if (DEBUG_TRANSPORT) {
							logger.error("[DynamicChatTransport] Stream error:", error);
						}
						closed = true;
						try {
							controller.error(error);
						} catch {
							// Controller already closed.
						}
					}
				} finally {
					signal?.removeEventListener("abort", onAbort);
					if (!aborted) {
						safeClose(controller);
					}
				}
			},
			cancel() {
				aborted = true;
				signal?.removeEventListener("abort", onAbort);
				clearPendingResultMetadata(threadKey);
				void reader.cancel().catch(() => undefined);
			},
		});

		return new Response(stream, {
			headers: response.headers,
			status: response.status,
			statusText: response.statusText,
		});
	};
}

export type DynamicChatTransportOptions<UI_MESSAGE extends ChatMessage> = Omit<
	HttpChatTransportInitOptions<UI_MESSAGE>,
	"api"
> & {
	api: string | (() => string);
};

export class DynamicChatTransport<
	UI_MESSAGE extends ChatMessage,
> extends DefaultChatTransport<UI_MESSAGE> {
	private apiResolver: string | (() => string);

	constructor(options: DynamicChatTransportOptions<UI_MESSAGE>) {
		const { api, ...restOptions } = options;
		super({
			...restOptions,
			api: typeof api === "function" ? api() : api,
			fetch: createUIStreamInterceptFetch(fetch),
		});
		this.apiResolver = api;
	}

	protected getApiUrl(): string {
		return typeof this.apiResolver === "function" ? this.apiResolver() : this.apiResolver;
	}

	async sendMessages(
		options: Parameters<DefaultChatTransport<UI_MESSAGE>["sendMessages"]>[0],
	): ReturnType<DefaultChatTransport<UI_MESSAGE>["sendMessages"]> {
		this.api = this.getApiUrl();
		return super.sendMessages(options);
	}

	async reconnectToStream(
		options: Parameters<DefaultChatTransport<UI_MESSAGE>["reconnectToStream"]>[0],
	): ReturnType<DefaultChatTransport<UI_MESSAGE>["reconnectToStream"]> {
		this.api = this.getApiUrl();
		return super.reconnectToStream(options);
	}
}
