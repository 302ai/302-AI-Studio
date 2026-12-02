import type { ThinkingBudgetType } from "@shared/types";

export const THINKING_BUDGET_MAP: Record<ThinkingBudgetType, number> = {
	off: 0,
	low: 2000,
	medium: 4000,
	high: 8000,
	max: 16000,
};

/**
 * Placeholder used when a caller does not provide an API key. Provider SDKs
 * require a non-empty value to construct a client; the upstream service will
 * reject it. It is never a real credential.
 */
export const PLACEHOLDER_API_KEY = "sk-placeholder";

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
export const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const DEFAULT_302AI_BASE_URL = "https://api.302ai.com/v1";

/** Headers required by AI SDK's UI message stream protocol. */
export const UI_MESSAGE_STREAM_HEADERS = {
	"Content-Type": "text/event-stream",
	"Cache-Control": "no-cache",
	Connection: "keep-alive",
	"x-vercel-ai-ui-message-stream": "v1",
} as const;
