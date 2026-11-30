import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod/v4";
import type { RouterRequestBody } from "./types";

/** Machine-readable error codes shared by every local HTTP endpoint. */
export type ApiErrorCode =
	| "INVALID_JSON"
	| "INVALID_REQUEST"
	| "INVALID_PROVIDER"
	| "UPSTREAM_ERROR"
	| "GENERATION_FAILED"
	| "PARSE_FAILED"
	| "CONFIG_ERROR";

export interface ApiErrorDetail {
	path: string;
	message: string;
}

/**
 * Unified local API error body. `error` remains a human-readable string for
 * backward compatibility; `code` is stable for renderer-side branching.
 */
export interface ApiErrorBody {
	error: string;
	code: ApiErrorCode;
	details?: ApiErrorDetail[];
}

export function apiError(
	c: Context,
	status: ContentfulStatusCode,
	code: ApiErrorCode,
	message: string,
	details?: ApiErrorDetail[],
): Response {
	const body: ApiErrorBody = {
		error: message,
		code,
		...(details && details.length > 0 ? { details } : {}),
	};
	return c.json(body, status);
}

function toDetails(error: z.ZodError): ApiErrorDetail[] {
	return error.issues.map((issue) => ({
		path: issue.path.map((segment) => String(segment)).join("."),
		message: issue.message,
	}));
}

/** Read JSON, returning a normalized 400 response when the body is malformed. */
export async function readJsonOrError(c: Context): Promise<unknown | Response> {
	try {
		return await c.req.json();
	} catch {
		return apiError(c, 400, "INVALID_JSON", "Request body must be valid JSON");
	}
}

/** Validate a body against a schema, returning a normalized 400 response on failure. */
export function validateOrError<T>(c: Context, schema: z.ZodType<T>, value: unknown): T | Response {
	const parsed = schema.safeParse(value);
	if (!parsed.success) {
		return apiError(c, 400, "INVALID_REQUEST", "Invalid request body", toDetails(parsed.error));
	}
	return parsed.data;
}

export const providerTypeSchema = z.enum(["302ai", "openai", "anthropic", "gemini"]);

export const searchProviderSchema = z.enum(["search1api", "tavily", "exa", "bochaai"]);

export const thinkingBudgetSchema = z.enum(["off", "low", "medium", "high", "max"]);

export const codeAgentTypeSchema = z.enum(["remote", "local", "cloud"]);

const speedOptionsSchema = z.object({
	enabled: z.boolean(),
	speed: z.enum(["slow", "normal", "fast"]),
});

const messagePartSchema = z
	.object({
		type: z.string().min(1),
	})
	.passthrough();

const uiMessageSchema = z
	.object({
		id: z.string().optional(),
		role: z.enum(["system", "user", "assistant"]),
		parts: z.array(messagePartSchema).optional(),
		content: z.unknown().optional(),
		metadata: z.unknown().optional(),
	})
	.passthrough();

const skillSchema = z
	.object({
		name: z.string().min(1),
		isBuiltin: z.boolean().optional(),
		forceUse: z.boolean().optional(),
		content: z.string().optional(),
	})
	.passthrough();

/**
 * Strict schema for all five chat routes. Sampling ranges are intentionally
 * broad (providers differ) but reject structurally invalid and out-of-range
 * values before they reach an upstream model.
 */
export const chatRequestSchema = z
	.object({
		baseUrl: z.string().min(1).optional(),
		model: z.string().min(1).optional(),
		apiKey: z.string().optional(),
		temperature: z.number().min(0).max(2).optional(),
		topP: z.number().min(0).max(1).optional(),
		maxTokens: z.number().int().positive().max(1_000_000).optional(),
		frequencyPenalty: z.number().min(-2).max(2).optional(),
		presencePenalty: z.number().min(-2).max(2).optional(),
		isThinkingActive: z.boolean().optional(),
		isOnlineSearchActive: z.boolean().optional(),
		isOCRActive: z.boolean().optional(),
		isMCPActive: z.boolean().optional(),
		mcpServerIds: z.array(z.string().min(1)).max(64).optional(),
		autoParseUrl: z.boolean().optional(),
		searchProvider: searchProviderSchema.optional(),
		speedOptions: speedOptionsSchema.optional(),
		messages: z.array(uiMessageSchema).min(1).max(1000),
		language: z.string().max(64).optional(),
		threadId: z.string().min(1).max(256),
		sessionId: z.string().max(512).optional(),
		systemPrompt: z.string().max(1_000_000).optional(),
		mcpServers: z.array(z.string()).max(64).optional(),
		sandboxName: z.string().max(256).optional(),
		autoDeploy: z.boolean().optional(),
		skills: z.array(skillSchema).max(200).optional(),
		isCreateSkillMode: z.boolean().optional(),
		inPlanMode: z.boolean().optional(),
		inTaskOrchestrationMode: z.boolean().optional(),
		workspacePath: z.string().max(4096).optional(),
		thinkingBudget: thinkingBudgetSchema.optional(),
		reasoningEffort: thinkingBudgetSchema.optional(),
		vibeMode: codeAgentTypeSchema.optional(),
		agentType: z.number().int().min(0).max(1000).optional(),
		contextSummary: z.string().max(1_000_000).optional(),
		compressedMessageCount: z.number().int().min(0).max(100_000).optional(),
	})
	.passthrough();

export type ValidatedChatRequest = z.infer<typeof chatRequestSchema>;

/** Normalize optional collections/defaults without changing the external shape. */
export function normalizeChatRequest(request: ValidatedChatRequest): RouterRequestBody {
	return {
		...request,
		mcpServerIds: request.mcpServerIds ?? [],
		searchProvider: request.searchProvider ?? "search1api",
	} as unknown as RouterRequestBody;
}

const auxiliaryBaseSchema = {
	model: z.string().min(1),
	apiKey: z.string().optional(),
	baseUrl: z.string().min(1).optional(),
	providerType: providerTypeSchema,
};

export const titleGenerationSchema = z.object({
	...auxiliaryBaseSchema,
	messages: z.array(uiMessageSchema).min(1).max(1000),
	previousSummary: z.string().max(1_000_000).optional(),
	isFirstGeneration: z.boolean().optional(),
});

export const contextSummarySchema = z.object({
	...auxiliaryBaseSchema,
	messages: z.array(uiMessageSchema).min(1).max(1000),
	previousSummary: z.string().max(1_000_000).optional(),
	language: z.string().max(64).optional(),
});

export const suggestionsSchema = z.object({
	...auxiliaryBaseSchema,
	messages: z.array(uiMessageSchema).min(1).max(1000),
	language: z.string().max(64).optional(),
	count: z.number().int().min(1).max(20).optional(),
});

export const taskDecomposeSchema = z.object({
	...auxiliaryBaseSchema,
	requirement: z.string().min(1).max(200_000),
	count: z.number().int().min(1).max(20).optional(),
});

export const ssoQuerySchema = z
	.object({
		apikey: z.string().max(4096).optional(),
		uid: z.string().max(256).optional(),
		username: z.string().max(256).optional(),
		lang: z.string().max(256).optional(),
	})
	.passthrough();

export interface NormalizedSsoQuery {
	apikey?: string;
	uid?: string;
	username?: string;
	lang?: string;
}

/** Validate/sanitize SSO query parameters; malformed values degrade safely. */
export function normalizeSsoQuery(raw: Record<string, string>): NormalizedSsoQuery {
	const parsed = ssoQuerySchema.safeParse(raw);
	const value = parsed.success ? parsed.data : {};
	return {
		apikey: value.apikey?.trim() || undefined,
		uid: value.uid,
		username: value.username,
		lang: value.lang,
	};
}
