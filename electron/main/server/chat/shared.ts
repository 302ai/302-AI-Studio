import { createLogger } from "@shared/logger";
import type { ChatMessage, McpServer } from "@shared/types";
import {
	convertToModelMessages,
	createUIMessageStreamResponse,
	generateText,
	smoothStream,
	stepCountIs,
	ToolLoopAgent,
	type LanguageModel,
	type ModelMessage,
	type ToolSet,
	type UIMessage,
} from "ai";
import { chatParametersService } from "../../services/chat-parameters-service";
import { mcpService } from "../../services/mcp-service";
import { storageService } from "../../services/storage-service";
import { UI_MESSAGE_STREAM_HEADERS } from "../constant";
import type { ProviderType } from "../providers/model-factory";
import { applySamplingParams, type SamplingParams } from "../providers/model-factory";
import { getDelayForSpeed, smartChunking } from "../streaming/chunking";
import { createUIMessageStreamFromGenerator } from "../streaming/sse";
import type { RouterRequestBody, SpeedOptions } from "../types";
import { applyContextCompression } from "../utils";

const logger = createLogger("server");

type GenerateTextOptions = Parameters<typeof generateText>[0];

interface FeedbackMetadata {
	feedback?: "like" | "dislike" | string;
}

/** Add a feedback annotation to assistant messages without mutating the input. */
export function enhanceMessagesWithFeedback(messages: UIMessage[]): UIMessage[] {
	return messages.map((msg) => {
		const metadata = msg.metadata as FeedbackMetadata | undefined;
		if (msg.role !== "assistant" || !metadata?.feedback) {
			return msg;
		}

		const feedbackText =
			metadata.feedback === "like"
				? "[User feedback: 👍 Liked this response]"
				: "[User feedback: 👎 Disliked this response]";

		return {
			...msg,
			parts: [
				...msg.parts,
				{
					type: "text" as const,
					text: `\n\n${feedbackText}`,
				},
			],
		};
	});
}

function isEmptyModelMessage(message: ModelMessage): boolean {
	const content = (message as { content?: unknown }).content;
	if (content === null || content === undefined) {
		return true;
	}
	if (Array.isArray(content) && content.length === 0) {
		return true;
	}
	// Failed turns can leave an empty assistant message behind; upstream
	// providers reject them. Keep empty tool messages because they carry a
	// tool_call_id that must remain paired with the preceding tool call.
	return typeof content === "string" && content.trim() === "" && message.role !== "tool";
}

async function resolveMessagesWithTemplates(
	messages: UIMessage[],
	threadId: string | undefined,
	model: string,
): Promise<UIMessage[]> {
	if (!threadId) {
		return messages;
	}

	try {
		if (!(await chatParametersService.validateUserPromptTemplateVariables(threadId))) {
			return messages;
		}

		const lastUserMessage = [...messages].reverse().find((msg) => msg.role === "user");
		if (!lastUserMessage) {
			return messages;
		}

		const previousMessages = await chatParametersService.resolvePrevUserMsgsByUserPromptTemp(
			threadId,
			model,
			lastUserMessage.id,
		);
		const resolvedLastMessage = await chatParametersService.resolveLastUserTextByUserPromptTemp(
			threadId,
			lastUserMessage as unknown as ChatMessage,
			model,
		);

		return [...previousMessages, resolvedLastMessage] as unknown as UIMessage[];
	} catch (error) {
		logger.warn("Failed to resolve user prompt template variables, using raw messages:", error);
		return messages;
	}
}

/** Load MCP tools, treating any failure as "MCP unavailable" rather than failing the chat. */
export async function loadMcpTools(
	isMCPActive: boolean | undefined,
	mcpServerIds: string[] | undefined,
): Promise<ToolSet | undefined> {
	if (!isMCPActive || !Array.isArray(mcpServerIds) || mcpServerIds.length === 0) {
		return undefined;
	}

	try {
		const allServers = await storageService.getItemInternal("app-mcp-servers");
		if (!Array.isArray(allServers)) {
			return undefined;
		}

		const tools = await mcpService.getToolsFromServerIds(
			mcpServerIds,
			allServers as McpServer[],
		);
		const toolCount = tools ? Object.keys(tools).length : 0;
		if (toolCount === 0) {
			return undefined;
		}

		logger.debug(`Loaded ${toolCount} tools from MCP servers`);
		return tools;
	} catch (error) {
		logger.error("Failed to load MCP tools:", error);
		return undefined;
	}
}

export interface PreparedChatRequest {
	convertedMessages: ModelMessage[];
	effectiveSystemPrompt?: string;
	mcpTools?: ToolSet;
}

/**
 * Shared message pipeline used by every chat route:
 * template resolution -> context compression -> empty-message filtering ->
 * AI SDK conversion, with MCP tools loaded independently.
 */
export async function prepareChatRequest(
	body: RouterRequestBody,
	model: string,
): Promise<PreparedChatRequest> {
	const resolvedMessages = await resolveMessagesWithTemplates(
		body.messages,
		body.threadId,
		model,
	);

	let messagesToSend = resolvedMessages;
	let effectiveSystemPrompt = body.systemPrompt;

	if (body.contextSummary && body.compressedMessageCount && body.compressedMessageCount > 0) {
		const compressed = applyContextCompression(
			resolvedMessages,
			body.systemPrompt,
			body.contextSummary,
			body.compressedMessageCount,
		);
		messagesToSend = compressed.messages;
		effectiveSystemPrompt = compressed.systemPrompt;
	}

	const [mcpTools, converted] = await Promise.all([
		loadMcpTools(body.isMCPActive, body.mcpServerIds),
		convertToModelMessages(enhanceMessagesWithFeedback(messagesToSend)),
	]);

	const convertedMessages = converted.filter((message) => !isEmptyModelMessage(message));

	return {
		convertedMessages,
		effectiveSystemPrompt,
		mcpTools,
	};
}

export interface ChatResponseOptions {
	provider: ProviderType;
	modelId: string;
	model: LanguageModel;
	convertedMessages: ModelMessage[];
	effectiveSystemPrompt?: string;
	mcpTools?: ToolSet;
	sampling: SamplingParams;
	providerOptions?: Record<string, Record<string, boolean | string>>;
	defaultMaxOutputTokens?: number;
	speedOptions?: SpeedOptions;
}

function hasTools(tools: ToolSet | undefined): tools is ToolSet {
	return Boolean(tools && Object.keys(tools).length > 0);
}

/**
 * Non-streaming branch (image generation and similar models).
 * Emits a UI message stream with an immediate start event.
 */
export function createNonStreamingChatResponse(options: ChatResponseOptions): Response {
	const {
		model,
		convertedMessages,
		effectiveSystemPrompt,
		mcpTools,
		sampling,
		providerOptions,
		defaultMaxOutputTokens,
		provider,
		modelId,
	} = options;

	const generateOptions: GenerateTextOptions = {
		model,
		messages: convertedMessages,
		...(effectiveSystemPrompt ? { system: effectiveSystemPrompt } : {}),
		...(hasTools(mcpTools) ? { tools: mcpTools } : {}),
		...(providerOptions ? { providerOptions } : {}),
		...(defaultMaxOutputTokens ? { maxOutputTokens: defaultMaxOutputTokens } : {}),
	};
	applySamplingParams(generateOptions, sampling);

	const stream = createUIMessageStreamFromGenerator(
		async () => {
			const result = await generateText(generateOptions);
			return result.text || "";
		},
		modelId,
		provider,
	);

	return new Response(stream, {
		status: 200,
		headers: UI_MESSAGE_STREAM_HEADERS,
	});
}

/**
 * Streaming branch: runs the tool-loop agent and converts its output into the
 * AI SDK UI message stream protocol.
 */
export async function createStreamingChatResponse(options: ChatResponseOptions): Promise<Response> {
	const {
		model,
		convertedMessages,
		effectiveSystemPrompt,
		mcpTools,
		sampling,
		providerOptions,
		defaultMaxOutputTokens,
		speedOptions,
		provider,
		modelId,
	} = options;

	const agentSettings = {
		model,
		...(effectiveSystemPrompt ? { instructions: effectiveSystemPrompt } : {}),
		...(hasTools(mcpTools) ? { tools: mcpTools } : {}),
		...(providerOptions ? { providerOptions } : {}),
		...(defaultMaxOutputTokens ? { maxOutputTokens: defaultMaxOutputTokens } : {}),
		stopWhen: stepCountIs(20),
	};
	applySamplingParams(agentSettings, sampling);

	const result = await new ToolLoopAgent(agentSettings).stream({
		messages: convertedMessages,
		...(speedOptions?.enabled
			? {
					experimental_transform: smoothStream({
						chunking: smartChunking,
						delayInMs: getDelayForSpeed(speedOptions.speed),
					}),
				}
			: {}),
	});

	const stream = result.toUIMessageStream({
		messageMetadata: () => ({
			model: modelId,
			provider,
			createdAt: new Date().toISOString(),
		}),
	});

	return createUIMessageStreamResponse({ stream });
}
