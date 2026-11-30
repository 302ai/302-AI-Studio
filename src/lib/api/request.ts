/**
 * Shared helpers for renderer-side local HTTP calls.
 *
 * Responsibilities:
 * - combine caller abort signals with per-request timeouts,
 * - normalize the local server's `{ error, code }` response into a typed error,
 * - provide abort-aware retry/sleep for task generation.
 */

export class ApiRequestError extends Error {
	readonly code: string;
	readonly status?: number;

	constructor(message: string, code = "REQUEST_FAILED", status?: number) {
		super(message);
		this.name = "ApiRequestError";
		this.code = code;
		this.status = status;
	}
}

export function isAbortError(error: unknown): boolean {
	return (
		(error instanceof DOMException && error.name === "AbortError") ||
		(error instanceof Error && error.name === "AbortError")
	);
}

interface ErrorBodyLike {
	error?: unknown;
	code?: unknown;
	message?: unknown;
}

function extractErrorFields(body: unknown, fallback: string): { message: string; code?: string } {
	if (!body || typeof body !== "object") {
		return { message: fallback };
	}

	const candidate = body as ErrorBodyLike;
	let message = fallback;
	let code: string | undefined;

	if (typeof candidate.error === "string") {
		message = candidate.error;
	} else if (candidate.error && typeof candidate.error === "object") {
		const nested = candidate.error as { message?: unknown; code?: unknown };
		if (typeof nested.message === "string") {
			message = nested.message;
		}
		if (typeof nested.code === "string") {
			code = nested.code;
		}
	}

	if (typeof candidate.message === "string") {
		message = candidate.message;
	}
	if (typeof candidate.code === "string") {
		code = candidate.code;
	}

	return { message, code };
}

/** Convert a non-2xx local response into a typed, code-bearing error. */
export async function parseApiError(
	response: Response,
	fallback: string,
): Promise<ApiRequestError> {
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		body = undefined;
	}

	const { message, code } = extractErrorFields(body, fallback);
	return new ApiRequestError(
		message || `${fallback} (${response.status})`,
		code ?? `HTTP_${response.status}`,
		response.status,
	);
}

interface TimeoutSignal {
	signal?: AbortSignal;
	cleanup: () => void;
}

/** Combine a caller signal with an optional timeout, with cleanup for fallbacks. */
export function createTimeoutSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number | undefined,
): TimeoutSignal {
	if (!timeoutMs || timeoutMs <= 0) {
		return { signal, cleanup: () => undefined };
	}

	const anySignal = (
		AbortSignal as unknown as {
			any?: (signals: AbortSignal[]) => AbortSignal;
		}
	).any;

	if (typeof AbortSignal.timeout === "function" && anySignal) {
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		return {
			signal: signal ? anySignal([signal, timeoutSignal]) : timeoutSignal,
			cleanup: () => undefined,
		};
	}

	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort(new DOMException("Request timed out", "TimeoutError"));
	}, timeoutMs);

	const onAbort = () => controller.abort(signal?.reason);
	if (signal?.aborted) {
		controller.abort(signal.reason);
	} else {
		signal?.addEventListener("abort", onAbort, { once: true });
	}

	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		},
	};
}

export interface FetchJsonOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
}

/** Fetch and parse JSON with abort propagation, timeout and normalized errors. */
export async function fetchJson<T>(
	url: string,
	init: RequestInit,
	options: FetchJsonOptions = {},
): Promise<T> {
	const { signal, cleanup } = createTimeoutSignal(options.signal, options.timeoutMs);

	try {
		const response = await fetch(url, {
			...init,
			signal,
		});

		if (!response.ok) {
			throw await parseApiError(response, "Local API request failed");
		}

		try {
			return (await response.json()) as T;
		} catch {
			throw new ApiRequestError("Invalid JSON response from local API", "INVALID_RESPONSE");
		}
	} catch (error) {
		if (isAbortError(error) && options.signal?.aborted) {
			throw new DOMException("Aborted", "AbortError");
		}
		throw error;
	} finally {
		cleanup();
	}
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new DOMException("Aborted", "AbortError"));
			return;
		}

		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);

		const onAbort = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			reject(new DOMException("Aborted", "AbortError"));
		};

		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export interface RetryOptions extends FetchJsonOptions {
	retries?: number;
	retryDelayMs?: number;
}

function isRetryable(error: unknown): boolean {
	if (error instanceof ApiRequestError) {
		if (error.code === "INVALID_RESPONSE") {
			return false;
		}
		return error.status === undefined || error.status === 429 || error.status >= 500;
	}
	return !isAbortError(error);
}

/** Fetch JSON with bounded retries; caller aborts are never retried. */
export async function fetchJsonWithRetry<T>(
	url: string,
	init: RequestInit,
	options: RetryOptions = {},
): Promise<T> {
	const retries = options.retries ?? 0;
	const retryDelayMs = options.retryDelayMs ?? 500;

	for (let attempt = 0; ; attempt++) {
		try {
			return await fetchJson<T>(url, init, options);
		} catch (error) {
			if (options.signal?.aborted || !isRetryable(error) || attempt >= retries) {
				throw error;
			}

			await sleepWithSignal(retryDelayMs * 2 ** attempt, options.signal);
		}
	}
}
