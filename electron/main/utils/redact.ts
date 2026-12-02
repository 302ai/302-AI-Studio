/**
 * Redaction helpers for server logs.
 *
 * The local server receives provider credentials in request bodies and forwards
 * them to upstream services. None of those values may ever reach a log sink.
 * These helpers intentionally keep enough context for debugging (provider,
 * model, presence/mask of a credential) without exposing the credential itself.
 */

const SENSITIVE_KEY_PATTERN =
	/(?:api[-_]?key|authorization|auth[-_]?token|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|cookie|credential)/i;

const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const API_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{6,}\b/g;
const QUERY_SECRET_PATTERN =
	/([?&](?:api[-_]?key|apikey|key|token|access_token|auth)=)([^&\s#]+)/gi;

const MAX_DEPTH = 6;

/**
 * Mask a secret while keeping a small, non-reversible fingerprint so operators
 * can distinguish two credentials in logs.
 */
export function maskSecret(value: string | null | undefined): string {
	if (value === null || value === undefined) {
		return "<missing>";
	}

	const trimmed = value.trim();
	if (trimmed.length === 0) {
		return "<empty>";
	}
	if (trimmed.length <= 8) {
		return "***";
	}

	return `${trimmed.slice(0, 3)}***${trimmed.slice(-2)}`;
}

/** Return a redacted representation of a secret-bearing string. */
export function redactString(value: string): string {
	return value
		.replace(BEARER_PATTERN, (_match, scheme: string) => `${scheme} ***`)
		.replace(API_KEY_PATTERN, (match) => maskSecret(match))
		.replace(QUERY_SECRET_PATTERN, (_match, prefix: string) => `${prefix}***`);
}

function isSensitiveKey(key: string): boolean {
	return SENSITIVE_KEY_PATTERN.test(key);
}

/**
 * Recursively redact credential values from a log payload.
 *
 * Objects are walked defensively: circular references and very deep structures
 * are replaced with markers instead of throwing or dumping unbounded data.
 */
export function redactValue(
	value: unknown,
	depth = 0,
	seen: WeakSet<object> = new WeakSet(),
): unknown {
	if (typeof value === "string") {
		return redactString(value);
	}

	if (value === null || typeof value !== "object") {
		return value;
	}

	if (depth >= MAX_DEPTH) {
		return "[Truncated]";
	}

	if (seen.has(value)) {
		return "[Circular]";
	}
	seen.add(value);

	if (Array.isArray(value)) {
		return value.map((item) => redactValue(item, depth + 1, seen));
	}

	if (value instanceof Error) {
		return {
			name: value.name,
			message: redactString(value.message),
			stack: value.stack ? redactString(value.stack) : undefined,
		};
	}

	if (value instanceof Headers) {
		return redactHeaders(Object.fromEntries(value.entries()));
	}

	const result: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (isSensitiveKey(key)) {
			if (typeof entry === "string") {
				result[key] = maskSecret(entry);
			} else if (entry === null || entry === undefined) {
				result[key] = "<missing>";
			} else {
				result[key] = "<redacted>";
			}
			continue;
		}

		result[key] = redactValue(entry, depth + 1, seen);
	}

	return result;
}

/** Redact a set of HTTP headers, preserving header names for debugging. */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		result[key] = isSensitiveKey(key) ? maskSecret(value) : redactString(value);
	}
	return result;
}

/**
 * Redact a value before passing it to the logger. The returned value is safe to
 * JSON.stringify and still helps identify the provider/model being used.
 */
export function redactForLog(value: unknown): unknown {
	return redactValue(value);
}

/** Build a safe, credential-free description of a request body. */
export function describeRequestForLog(body: {
	model?: string;
	baseUrl?: string;
	apiKey?: string;
	messages?: unknown[];
}): Record<string, unknown> {
	return {
		model: body.model,
		baseUrl: body.baseUrl ? redactString(body.baseUrl) : undefined,
		apiKey: maskSecret(body.apiKey),
		messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
	};
}
