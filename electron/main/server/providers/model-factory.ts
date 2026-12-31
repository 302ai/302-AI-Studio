import { createAI302 } from "@302ai/ai-sdk";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ModelProvider } from "@shared/storage/provider";
import type { ThinkingBudgetType } from "@shared/types";
import { get302AIBaseUrlWithoutV1 } from "@shared/utils/302ai-base-url";
import { extractReasoningMiddleware, wrapLanguageModel } from "ai";
import { createCitationsFetch } from "../citations-processor";
import {
	DEFAULT_302AI_BASE_URL,
	DEFAULT_ANTHROPIC_BASE_URL,
	DEFAULT_GEMINI_BASE_URL,
	DEFAULT_OPENAI_BASE_URL,
	PLACEHOLDER_API_KEY,
} from "../constant";

export type ProviderType = ModelProvider["apiType"];

export type Provider302Options = Record<string, boolean | string>;

/**
 * Language model shape accepted by `wrapLanguageModel`. Derived from the AI
 * SDK to avoid importing `@ai-sdk/provider` directly from this app layer.
 */
export type ProviderLanguageModel = Parameters<typeof wrapLanguageModel>[0]["model"];

export interface ProviderClientOptions {
	providerType: ProviderType;
	model: string;
	baseUrl?: string;
	apiKey?: string;
	proxyFetch: typeof fetch;
}

export interface ChatModelOptions extends ProviderClientOptions {
	provider302Options: Provider302Options;
}

/** The 302.AI gateway serves Claude models through the native Anthropic protocol. */
export function isClaudeModel(model: string): boolean {
	return /claude/i.test(model);
}

export function isDeepSeekModel(model: string): boolean {
	return model.toLowerCase().includes("deepseek");
}

function resolveApiKey(apiKey: string | undefined): string {
	return apiKey || PLACEHOLDER_API_KEY;
}

export function resolveBaseUrl(
	providerType: ProviderType,
	baseUrl: string | undefined,
	fallback302BaseUrl: string = DEFAULT_302AI_BASE_URL,
): string {
	if (baseUrl) {
		return baseUrl;
	}

	switch (providerType) {
		case "302ai":
			return fallback302BaseUrl;
		case "openai":
			return DEFAULT_OPENAI_BASE_URL;
		case "anthropic":
			return DEFAULT_ANTHROPIC_BASE_URL;
		case "gemini":
			return DEFAULT_GEMINI_BASE_URL;
	}

	return fallback302BaseUrl;
}

/**
 * Map request flags to 302.AI provider options. These options are appended to
 * the upstream request body by `createCitationsFetch`.
 */
export function buildProvider302Options(input: {
	autoParseUrl?: boolean;
	isThinkingActive?: boolean;
	isOnlineSearchActive?: boolean;
	searchProvider?: string;
	isOCRActive?: boolean;
	reasoningEffort?: ThinkingBudgetType;
}): Provider302Options {
	const options: Provider302Options = {};

	if (input.autoParseUrl) {
		options["file-parse"] = true;
	}
	if (input.isThinkingActive) {
		options.fusion = true;
	}
	if (input.isOnlineSearchActive) {
		options["web-search"] = true;
		options["search-service"] = input.searchProvider ?? "search1api";
	}
	if (input.isOCRActive) {
		options["ocr_model"] = "gpt-4o-mini";
	}
	if (input.reasoningEffort && input.reasoningEffort !== "off") {
		options["reasoning_effort"] = input.reasoningEffort;
	}

	return options;
}

/**
 * Create the language model used by the five chat routes.
 *
 * For 302.AI, Claude models must use the native Anthropic endpoint while all
 * other models use the OpenAI-compatible 302.AI client. The citations fetch is
 * only installed for the OpenAI-compatible path because it rewrites
 * OpenAI-style SSE chunks.
 */
export function createChatLanguageModel(options: ChatModelOptions): ProviderLanguageModel {
	const { providerType, model, baseUrl, apiKey, proxyFetch, provider302Options } = options;

	switch (providerType) {
		case "302ai": {
			if (isClaudeModel(model)) {
				const anthropic = createAnthropic({
					baseURL: resolveBaseUrl("302ai", baseUrl),
					apiKey: resolveApiKey(apiKey),
					fetch: proxyFetch,
				});
				return anthropic.chat(model);
			}

			// createAI302 builds URLs as `${baseURL}/v1/chat/completions`, while
			// provider entries store an OpenAI-style base URL ending with `/v1`;
			// strip it to avoid a doubled `/v1/v1/...` upstream path that 404s.
			const ai302 = createAI302({
				baseURL: get302AIBaseUrlWithoutV1(resolveBaseUrl("302ai", baseUrl)),
				apiKey: resolveApiKey(apiKey),
				fetch: createCitationsFetch(provider302Options, proxyFetch),
			});
			const modelOptions = isDeepSeekModel(model)
				? { thinking: { type: "enabled" as const } }
				: {};
			return ai302.chatModel(model, modelOptions);
		}
		case "openai": {
			const openai = createOpenAI({
				baseURL: resolveBaseUrl("openai", baseUrl),
				apiKey: resolveApiKey(apiKey),
				fetch: proxyFetch,
			});
			return openai.chat(model);
		}
		case "anthropic": {
			const anthropic = createAnthropic({
				baseURL: resolveBaseUrl("anthropic", baseUrl),
				apiKey: resolveApiKey(apiKey),
				fetch: proxyFetch,
			});
			return anthropic.chat(model);
		}
		case "gemini": {
			const google = createGoogleGenerativeAI({
				baseURL: resolveBaseUrl("gemini", baseUrl),
				apiKey: resolveApiKey(apiKey),
				fetch: proxyFetch,
			});
			return google.chat(model);
		}
	}
}

/**
 * Create the language model used by title/summary/suggestion/task helpers.
 * These routes use the OpenAI-compatible client for 302.AI (no citations
 * interception) and the same native clients as the chat routes otherwise.
 */
export function createAuxiliaryLanguageModel(
	options: ProviderClientOptions,
): ProviderLanguageModel {
	const { providerType, model, baseUrl, apiKey, proxyFetch } = options;

	switch (providerType) {
		case "302ai": {
			if (isClaudeModel(model)) {
				const anthropic = createAnthropic({
					baseURL: resolveBaseUrl("302ai", baseUrl),
					apiKey: resolveApiKey(apiKey),
					fetch: proxyFetch,
				});
				return anthropic.chat(model);
			}

			const openai = createOpenAICompatible({
				name: "302.AI",
				baseURL: resolveBaseUrl("302ai", baseUrl),
				apiKey: resolveApiKey(apiKey),
				fetch: proxyFetch,
			});
			return openai.chatModel(model);
		}
		case "openai": {
			const openai = createOpenAI({
				baseURL: resolveBaseUrl("openai", baseUrl),
				apiKey: resolveApiKey(apiKey),
				fetch: proxyFetch,
			});
			return openai.chat(model);
		}
		case "anthropic": {
			const anthropic = createAnthropic({
				baseURL: resolveBaseUrl("anthropic", baseUrl),
				apiKey: resolveApiKey(apiKey),
				fetch: proxyFetch,
			});
			return anthropic.chat(model);
		}
		case "gemini": {
			const google = createGoogleGenerativeAI({
				baseURL: resolveBaseUrl("gemini", baseUrl),
				apiKey: resolveApiKey(apiKey),
				fetch: proxyFetch,
			});
			return google.chat(model);
		}
	}
}

export interface SamplingParams {
	temperature?: number;
	topP?: number;
	maxTokens?: number;
	frequencyPenalty?: number;
	presencePenalty?: number;
}

interface SamplingTarget {
	temperature?: number;
	topP?: number;
	maxOutputTokens?: number;
	frequencyPenalty?: number;
	presencePenalty?: number;
}

/**
 * Copy defined sampling parameters onto an AI SDK generate/agent config.
 * `maxTokens` is mapped to the AI SDK's `maxOutputTokens` field.
 */
export function applySamplingParams<T extends SamplingTarget>(
	target: T,
	params: SamplingParams,
): T {
	if (params.temperature !== undefined && params.temperature !== null) {
		target.temperature = params.temperature;
	}
	if (params.topP !== undefined && params.topP !== null) {
		target.topP = params.topP;
	}
	if (params.maxTokens !== undefined && params.maxTokens !== null) {
		target.maxOutputTokens = params.maxTokens;
	}
	if (params.frequencyPenalty !== undefined && params.frequencyPenalty !== null) {
		target.frequencyPenalty = params.frequencyPenalty;
	}
	if (params.presencePenalty !== undefined && params.presencePenalty !== null) {
		target.presencePenalty = params.presencePenalty;
	}
	return target;
}

/**
 * Add the standard `think`/`thinking` reasoning tag extraction middleware.
 * `providerId` is only set for 302.AI to preserve the existing model metadata.
 */
export function wrapWithReasoningMiddleware(
	model: ProviderLanguageModel,
	providerId?: string,
): ProviderLanguageModel {
	return wrapLanguageModel({
		model,
		middleware: [
			extractReasoningMiddleware({ tagName: "think" }),
			extractReasoningMiddleware({ tagName: "thinking" }),
		],
		...(providerId ? { providerId } : {}),
	});
}
