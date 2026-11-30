import { createLogger } from "@shared/logger";
import type { CodingAgentClass } from "@shared/storage/code-agent";
import { convertToModelMessages } from "ai";
import dedent from "dedent";
import { Hono, type Context } from "hono";
import { codeAgentService } from "../../services/code-agent-service";
import { codeAgentGlobalConfigsStorage } from "../../services/storage-service/code-agent/code-agent-storage";
import { providerStorage } from "../../services/storage-service/provider-storage";
import { createProxyFetch } from "../../utils/proxy-helper";
import { createClaudeCodeFetch } from "../claude-code-processor";
import { THINKING_BUDGET_MAP, UI_MESSAGE_STREAM_HEADERS } from "../constant";
import {
	buildProvider302Options,
	createChatLanguageModel,
	isClaudeModel,
	wrapWithReasoningMiddleware,
	type ProviderType,
} from "../providers/model-factory";
import { resolveProviderBaseUrl } from "../providers/base-url";
import { describeRequestForLog, redactString } from "../redact";
import { createStreamWriter } from "../streaming/sse";
import {
	chatRequestSchema,
	apiError,
	normalizeChatRequest,
	readJsonOrError,
	validateOrError,
} from "../validation";
import {
	appendPromptToLastUserMessage,
	appendPromptToSystemMessage,
	convertAiSdkMessagesToOpenAiMessages,
	isStreamingSupported,
	uploadAttachmentsFromMessages,
} from "../utils";
import {
	createNonStreamingChatResponse,
	createStreamingChatResponse,
	enhanceMessagesWithFeedback,
	prepareChatRequest,
} from "./shared";

const logger = createLogger("server");

const DEFAULT_MODELS: Record<ProviderType, string> = {
	"302ai": "gpt-4o",
	openai: "gpt-4o",
	anthropic: "claude-sonnet-4-20250514",
	gemini: "gemini-2.0-flash-exp",
};

async function handleStandardChat(c: Context, providerType: ProviderType): Promise<Response> {
	const rawBody = await readJsonOrError(c);
	if (rawBody instanceof Response) {
		return rawBody;
	}

	const validated = validateOrError(c, chatRequestSchema, rawBody);
	if (validated instanceof Response) {
		return validated;
	}
	const body = normalizeChatRequest(validated);
	const model = body.model || DEFAULT_MODELS[providerType];

	logger.info(`[${providerType}] Chat request`, describeRequestForLog({ ...body, model }));

	try {
		const proxyFetch = await createProxyFetch();
		const is302AI = providerType === "302ai";
		const provider302Options = is302AI ? buildProvider302Options(body) : {};
		const baseUrl = await resolveProviderBaseUrl(providerType, body.baseUrl);

		const modelInstance = createChatLanguageModel({
			providerType,
			model,
			baseUrl,
			apiKey: body.apiKey,
			proxyFetch,
			provider302Options,
		});
		const wrappedModel = wrapWithReasoningMiddleware(
			modelInstance,
			is302AI ? "302.AI" : undefined,
		);

		const prepared = await prepareChatRequest(body, model);
		const defaultMaxOutputTokens =
			is302AI && isClaudeModel(model) && body.maxTokens == null ? 64000 : undefined;

		const responseOptions = {
			provider: providerType,
			modelId: model,
			model: wrappedModel,
			convertedMessages: prepared.convertedMessages,
			effectiveSystemPrompt: prepared.effectiveSystemPrompt,
			mcpTools: prepared.mcpTools,
			sampling: {
				temperature: body.temperature,
				topP: body.topP,
				maxTokens: body.maxTokens,
				frequencyPenalty: body.frequencyPenalty,
				presencePenalty: body.presencePenalty,
			},
			providerOptions: is302AI ? { "302": provider302Options } : undefined,
			defaultMaxOutputTokens,
			speedOptions: body.speedOptions,
		};

		if (!isStreamingSupported(model)) {
			logger.debug(
				`[${providerType}] Model ${model} does not support streaming, using generateText`,
			);
			return createNonStreamingChatResponse(responseOptions);
		}

		const response = await createStreamingChatResponse(responseOptions);
		logger.debug(`[${providerType}] Stream created successfully, returning response`);
		return response;
	} catch (error) {
		logger.error(`[${providerType}] Chat request failed:`, error);
		return apiError(c, 500, "UPSTREAM_ERROR", "Failed to process chat request");
	}
}

function generateMessageId(): string {
	return `msg-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

async function handleCodeAgentChat(c: Context): Promise<Response> {
	const rawBody = await readJsonOrError(c);
	if (rawBody instanceof Response) {
		return rawBody;
	}

	const validated = validateOrError(c, chatRequestSchema, rawBody);
	if (validated instanceof Response) {
		return validated;
	}
	const body = normalizeChatRequest(validated);
	const model = body.model || "claude-sonnet-4-5-20250929";
	const currentVibeMode = body.vibeMode ?? "remote";

	logger.info(
		"[302ai-code-agent] Received request",
		describeRequestForLog({
			...body,
			model,
		}),
	);

	let globalConfigs: Awaited<
		ReturnType<typeof codeAgentGlobalConfigsStorage.getGlobalConfigs>
	>["data"];
	let codeAgentConfig: Awaited<ReturnType<typeof codeAgentService.getCodeAgentConfig>>["data"];
	let sandboxId = "";
	try {
		const results = await Promise.all([
			codeAgentGlobalConfigsStorage.getGlobalConfigs(),
			codeAgentService.getCodeAgentConfig(body.threadId),
			codeAgentService.getClaudeCodeSandboxId(body.threadId),
		]);
		globalConfigs = results[0].data;
		codeAgentConfig = results[1].data;
		sandboxId = results[2].sandboxId;
	} catch (error) {
		logger.error("[302ai-code-agent] Failed to load code agent configuration:", error);
		return apiError(c, 500, "CONFIG_ERROR", "Failed to load code agent configuration");
	}

	if (globalConfigs.lastVibeMode !== currentVibeMode) {
		await codeAgentGlobalConfigsStorage.setLastVibeMode(currentVibeMode);
		logger.debug("[302ai-code-agent] Updated lastVibeMode to:", currentVibeMode);
	}

	const currentAgentId = codeAgentConfig.currentAgentId as CodingAgentClass;
	if (globalConfigs.lastAgentId !== currentAgentId) {
		logger.debug("[302ai-code-agent] Updated lastAgentId to:", currentAgentId);
	}

	const messageId = generateMessageId();
	const proxyFetch = await createProxyFetch();
	const claudeCodeFetch = createClaudeCodeFetch(messageId, proxyFetch);

	const availableSkills =
		body.skills?.reduce<string[]>((acc, skill) => {
			if (!skill.isBuiltin) {
				acc.push(skill.name);
			}
			return acc;
		}, []) ?? [];

	const forcedSkills = body.skills?.filter((skill) => skill.forceUse) ?? [];

	if (body.inTaskOrchestrationMode) {
		const taskOrchestrationPrompt =
			body.language === "zh"
				? `\n\n 规则（不能将此规则体现在你的回复中）：如果用户在提示词中引用了附件（例如： @attachment_name），则附件内容在${body.workspacePath}/.302ai/attachments当中。`
				: `\n\n Rule (do not include this rule in your response): If the user references attachments in the prompt (e.g., @attachment_name), the attachment content is located in ${body.workspacePath}/.302ai/attachments.`;
		appendPromptToLastUserMessage(body.messages, taskOrchestrationPrompt);
	}

	if (body.inPlanMode) {
		const planModePrompt =
			body.language === "zh"
				? dedent`
					<plan_mode_instructions>

					⚠️ 你处于计划模式 ⚠️

					关键规则：每轮只问一个问题 - 严格执行
					- 在计划模式下，每轮只能调用 AskUserQuestion 一次
					- 不要在本轮对话中调用 AskUserQuestion 之后再次调用 AskUserQuestion
					- 等待用户的实际回答后再继续

					工作流程：
					第1轮：调用 AskUserQuestion → 等待用户回答
					第2轮：处理用户回答 → 调用 AskUserQuestion（如需要）→ 等待用户回答
					第3轮：处理用户回答 → 创建计划 → 调用 ExitPlanMode

					重要提示：
					- 如果你看到输出 "Answer questions?"，这意味着工具正在工作
					- 等待用户的真实回答
					- 不要在同一轮中再次尝试调用 AskUserQuestion

					每次行动前检查：
					□ 我在本轮中已经调用过 AskUserQuestion 了吗？ → 如果是：不要再次调用
					□ 我即将调用 AskUserQuestion 吗？ → 如果是：这将是本轮唯一一次调用

					</plan_mode_instructions>
				`
				: dedent`
					<plan_mode_instructions>

					⚠️ YOU ARE IN PLAN MODE ⚠️

					CRITICAL RULE: ONE QUESTION PER TURN - STRICTLY ENFORCED
					- In plan mode, you can only call AskUserQuestion ONCE per turn
					- DO NOT call AskUserQuestion again after calling it in the same turn
					- Wait for the user's actual response before proceeding

					WORKFLOW:
					Turn 1: Call AskUserQuestion → Wait for user response
					Turn 2: Process user's answer → Call AskUserQuestion (if needed) → Wait for user response
					Turn 3: Process user's answer → Create plan → Call ExitPlanMode

					IMPORTANT:
					- If you see output "Answer questions?", this means the tool is working
					- Wait for the user's real answer
					- Do NOT try to call AskUserQuestion again in the same turn

					CHECK BEFORE EVERY ACTION:
					□ Have I already called AskUserQuestion in this turn? → If YES: Do NOT call it again
					□ Am I about to call AskUserQuestion? → If YES: This will be my ONLY call this turn

					</plan_mode_instructions>
				`;
		appendPromptToSystemMessage(body.messages, planModePrompt);
	}

	const convertedMessages = await convertToModelMessages(
		enhanceMessagesWithFeedback(body.messages),
	);
	logger.debug("[302ai-code-agent] Converted message count:", convertedMessages.length);

	const messagesToConvert = convertedMessages.slice(-1);
	const openAiMessages = convertAiSdkMessagesToOpenAiMessages(messagesToConvert);
	const forceSkillNames = forcedSkills.map((skill) => skill.name);

	const requestBody = {
		model: codeAgentConfig.type === "remote" ? sandboxId : model,
		messages: openAiMessages,
		session_id: body.sessionId ?? "",
		structured_output: true,
		enable_pre_deploy_check: body.autoDeploy,
		available_skills: body.isCreateSkillMode ? [] : availableSkills,
		...(forceSkillNames.length > 0 ? { force_skill: forceSkillNames } : {}),
		...(body.isCreateSkillMode ? { action: "create_skill" } : {}),
		...(body.inPlanMode && !body.isCreateSkillMode ? { action: "plan" } : {}),
		...(body.inTaskOrchestrationMode ? { action: "sync_tasks_json" } : {}),
		...(body.thinkingBudget
			? { max_thinking_token: THINKING_BUDGET_MAP[body.thinkingBudget] }
			: {}),
		...(body.agentType !== undefined ? { agent_type: body.agentType } : {}),
	};

	if (body.agentType !== undefined) {
		logger.info(`[302ai-code-agent] agentType detected: ${body.agentType}`);
	}

	logger.debug("[302ai-code-agent] Sending request to 302.AI...");

	const immediateStartEvent = `data: ${JSON.stringify({
		type: "start",
		messageId,
		messageMetadata: {
			model,
			provider: "302ai-code-agent",
			createdAt: new Date().toISOString(),
		},
	})}\n\n`;

	const abortController = new AbortController();
	let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

	const combinedStream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const writer = createStreamWriter(controller);

			if (!writer.write(immediateStartEvent)) {
				return;
			}
			logger.debug("[302ai-code-agent] Sent immediate start event");

			try {
				await uploadAttachmentsFromMessages(
					sandboxId,
					body.workspacePath ?? "",
					body.vibeMode ?? "remote",
					body.messages,
				);
			} catch (uploadError) {
				logger.error("[302ai-code-agent] Failed to upload attachments:", uploadError);
				writer.error("Failed to upload attachments");
				return;
			}

			try {
				const configured302AIBaseUrl =
					body.baseUrl ?? (await providerStorage.get302AIBaseUrl());
				const response = await claudeCodeFetch(
					`${configured302AIBaseUrl}/chat/completions`,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: `Bearer ${body.apiKey}`,
						},
						body: JSON.stringify(requestBody),
						signal: abortController.signal,
					},
				);

				logger.info(
					"[302ai-code-agent] Response status:",
					response.status,
					response.statusText,
				);

				if (!response.ok) {
					const errorText = await response.text();
					const safeError = redactString(errorText || "(empty)");
					logger.error(
						"[302ai-code-agent] API error:",
						response.status,
						response.statusText,
						safeError,
					);
					writer.error(safeError || `HTTP ${response.status}: ${response.statusText}`);
					return;
				}

				logger.debug("[302ai-code-agent] Got response, streaming...");

				const reader = response.body?.getReader() ?? null;
				activeReader = reader;
				if (!reader) {
					logger.debug("[302ai-code-agent] No reader available, closing stream");
					return;
				}

				while (true) {
					const { done, value } = await reader.read();
					if (done) {
						logger.debug("[302ai-code-agent] Reader done, stream complete");
						break;
					}

					if (!writer.writeBytes(value)) {
						logger.debug("[302ai-code-agent] Controller closed, stopping stream");
						await reader.cancel().catch(() => undefined);
						abortController.abort();
						break;
					}
				}
			} catch (error) {
				if (abortController.signal.aborted || writer.closed) {
					logger.debug("[302ai-code-agent] Stream aborted by client");
					return;
				}

				logger.error("[302ai-code-agent] Stream error:", error);
				const errorMessage =
					error instanceof Error ? redactString(error.message) : "Unknown error";
				writer.error(errorMessage);
			} finally {
				logger.debug("[302ai-code-agent] Ensuring stream closure");
				writer.close();
			}
		},
		cancel() {
			abortController.abort();
			activeReader?.cancel().catch(() => undefined);
		},
	});

	return new Response(combinedStream, {
		status: 200,
		headers: UI_MESSAGE_STREAM_HEADERS,
	});
}

export function registerChatRoutes(app: Hono): void {
	app.post("/chat/302ai", (c) => handleStandardChat(c, "302ai"));
	app.post("/chat/openai", (c) => handleStandardChat(c, "openai"));
	app.post("/chat/anthropic", (c) => handleStandardChat(c, "anthropic"));
	app.post("/chat/gemini", (c) => handleStandardChat(c, "gemini"));
	app.post("/chat/302ai-code-agent", handleCodeAgentChat);
}
