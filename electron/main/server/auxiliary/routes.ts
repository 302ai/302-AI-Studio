import { createLogger } from "@shared/logger";
import { parseGeneratedTitleContent } from "@shared/utils/title-generation";
import { convertToModelMessages, type UIMessage } from "ai";
import { Hono } from "hono";
import { createProxyFetch } from "../../utils/proxy-helper";
import { createAuxiliaryLanguageModel, type ProviderType } from "../providers/model-factory";
import { resolveProviderBaseUrl } from "../providers/base-url";
import { redactString } from "../redact";
import { generateTextWithContinuation } from "../streaming/continuation";
import { enhanceMessagesWithFeedback } from "../chat/shared";
import {
	apiError,
	contextSummarySchema,
	readJsonOrError,
	suggestionsSchema,
	taskDecomposeSchema,
	titleGenerationSchema,
	validateOrError,
} from "../validation";
import {
	parseContextSummaryResponse,
	parseLenientJson,
	parseSuggestionsResponse,
	parseTaskDecompositionResponse,
} from "./parsers";
import {
	buildContextSummaryPrompt,
	buildConversationText,
	buildTitlePrompt,
	getSuggestionsPrompt,
	getTaskDecomposePrompt,
} from "./prompts";

const logger = createLogger("server");

interface AuxiliaryModelInput {
	providerType: ProviderType;
	model: string;
	apiKey?: string;
	baseUrl?: string;
}

async function createAuxiliaryModel(request: AuxiliaryModelInput) {
	const proxyFetch = await createProxyFetch();
	const baseUrl = await resolveProviderBaseUrl(request.providerType, request.baseUrl);
	return createAuxiliaryLanguageModel({
		providerType: request.providerType,
		model: request.model,
		baseUrl,
		apiKey: request.apiKey,
		proxyFetch,
	});
}

export function registerAuxiliaryRoutes(app: Hono): void {
	app.post("/generate-title", async (c) => {
		const raw = await readJsonOrError(c);
		if (raw instanceof Response) {
			return raw;
		}

		const request = validateOrError(c, titleGenerationSchema, raw);
		if (request instanceof Response) {
			return request;
		}

		try {
			const languageModel = await createAuxiliaryModel(request);
			const conversationText = buildConversationText(
				request.messages as unknown as UIMessage[],
			);
			const prompt = buildTitlePrompt({
				conversationText,
				previousSummary: request.previousSummary,
				isFirstGeneration: request.isFirstGeneration,
			});
			const { text } = await generateTextWithContinuation({
				model: languageModel,
				prompt,
				maxOutputTokens: 2048,
			});

			const { title, summary } = parseGeneratedTitleContent(
				text,
				request.previousSummary ?? "",
			);
			return c.json({ title, summary });
		} catch (error) {
			logger.error("Title generation error:", error);
			return apiError(c, 500, "GENERATION_FAILED", "Failed to generate title");
		}
	});

	app.post("/generate-context-summary", async (c) => {
		const raw = await readJsonOrError(c);
		if (raw instanceof Response) {
			return raw;
		}

		const request = validateOrError(c, contextSummarySchema, raw);
		if (request instanceof Response) {
			return request;
		}

		try {
			const languageModel = await createAuxiliaryModel(request);
			const conversationText = buildConversationText(
				request.messages as unknown as UIMessage[],
			);
			const prompt = buildContextSummaryPrompt({
				conversationText,
				previousSummary: request.previousSummary,
			});
			const { text } = await generateTextWithContinuation({
				model: languageModel,
				prompt,
				maxOutputTokens: 2048,
			});

			const { summary } = parseContextSummaryResponse(text);
			return c.json({ summary });
		} catch (error) {
			logger.error("Context summary generation error:", error);
			return apiError(c, 500, "GENERATION_FAILED", "Failed to generate context summary");
		}
	});

	app.post("/generate-suggestions", async (c) => {
		const raw = await readJsonOrError(c);
		if (raw instanceof Response) {
			return raw;
		}

		const request = validateOrError(c, suggestionsSchema, raw);
		if (request instanceof Response) {
			return request;
		}

		const count = request.count ?? 3;

		try {
			logger.debug("[Suggestions] Starting to generate suggestions...");
			const languageModel = await createAuxiliaryModel(request);
			const convertedMessages = await convertToModelMessages(
				enhanceMessagesWithFeedback(request.messages as unknown as UIMessage[]),
			);
			const { text } = await generateTextWithContinuation({
				model: languageModel,
				messages: [
					...convertedMessages,
					{ role: "user", content: getSuggestionsPrompt(request.language, count) },
				],
				maxOutputTokens: 2048,
			});

			logger.debug("[Suggestions] Received text:", redactString(text));

			let parsed: unknown;
			try {
				parsed = parseLenientJson(text);
			} catch (parseError) {
				logger.error("[Suggestions] Failed to parse JSON:", parseError);
				return apiError(c, 500, "PARSE_FAILED", "Failed to parse suggestions");
			}

			const suggestions = parseSuggestionsResponse(parsed, count);
			if (!suggestions) {
				logger.info("[Suggestions] Invalid suggestions format");
				return apiError(c, 500, "PARSE_FAILED", "Invalid suggestions format");
			}

			return c.json({ suggestions });
		} catch (error) {
			logger.error("[Suggestions] Failed to generate suggestions:", error);
			return apiError(c, 500, "GENERATION_FAILED", "Failed to generate suggestions");
		}
	});

	app.post("/decompose-tasks", async (c) => {
		const raw = await readJsonOrError(c);
		if (raw instanceof Response) {
			return raw;
		}

		const request = validateOrError(c, taskDecomposeSchema, raw);
		if (request instanceof Response) {
			return request;
		}

		const count = request.count ?? 3;

		try {
			logger.debug("[TaskDecompose] Starting task decomposition with model:", request.model);
			const languageModel = await createAuxiliaryModel(request);
			const { text } = await generateTextWithContinuation({
				model: languageModel,
				messages: [
					{
						role: "user",
						content: `${getTaskDecomposePrompt(count)}\n\n用户需求：\n${request.requirement}`,
					},
				],
				maxOutputTokens: 2048,
			});

			logger.debug("[TaskDecompose] Received text:", redactString(text));

			let parsed: unknown;
			try {
				parsed = parseLenientJson(text);
			} catch (parseError) {
				logger.error("[TaskDecompose] Failed to parse JSON:", parseError);
				return apiError(c, 500, "PARSE_FAILED", "Failed to decompose tasks");
			}

			const tasks = parseTaskDecompositionResponse(parsed);
			logger.debug("[TaskDecompose] Parsed tasks:", tasks.length);
			return c.json({ tasks });
		} catch (error) {
			logger.error("[TaskDecompose] Model failed:", error);
			return apiError(c, 500, "GENERATION_FAILED", "Failed to decompose tasks");
		}
	});
}
