/**
 * Backwards-compatible re-export. The implementation now lives in
 * `electron/main/utils/redact.ts` so API clients, services and the local
 * server share one redaction policy.
 */
export {
	describeRequestForLog,
	maskSecret,
	redactForLog,
	redactHeaders,
	redactString,
	redactValue,
} from "../utils/redact";
