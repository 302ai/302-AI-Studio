import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSSEResponse, makeUIMessage, parseSSEPayloads } from "./test-helpers";

const aiMocks = vi.hoisted(() => {
	const logs: Array<{
		level: string;
		category: string;
		message: string;
		args: unknown[];
	}> = [];
	const agents: Array<{ settings: unknown; streamOptions: unknown }> = [];
	const state: { streamError: Error | null } = { streamError: null };
	const generateText = vi.fn();

	function createChunkStream(): ReadableStream<unknown> {
		const chunks = [
			{ type: "start", messageId: "mock-message" },
			{ type: "start-step" },
			{ type: "text-start", id: "text-1" },
			{ type: "text-delta", id: "text-1", delta: "mock-response-text" },
			{ type: "text-end", id: "text-1" },
			{ type: "finish-step" },
			{ type: "finish" },
		];

		return new ReadableStream<unknown>({
			start(controller) {
				for (const chunk of chunks) {
					controller.enqueue(chunk);
				}
				controller.close();
			},
		});
	}

	class MockAgent {
		constructor(settings: unknown) {
			agents.push({ settings, streamOptions: undefined });
		}

		async stream(
			options: unknown,
		): Promise<{ toUIMessageStream: () => ReadableStream<unknown> }> {
			const agent = agents.at(-1);
			if (agent) {
				agent.streamOptions = options;
			}
			if (state.streamError) {
				throw state.streamError;
			}
			return { toUIMessageStream: () => createChunkStream() };
		}
	}

	return { logs, agents, state, generateText, MockAgent };
});

const providerMocks = vi.hoisted(() => ({
	createOpenAI: vi.fn(),
	createAnthropic: vi.fn(),
	createGoogleGenerativeAI: vi.fn(),
	createOpenAICompatible: vi.fn(),
	createAI302: vi.fn(),
}));

const serviceMocks = vi.hoisted(() => ({
	fetchMock: vi.fn(),
	createProxyFetch: vi.fn(),
	storageGetItem: vi.fn(),
	getMcpTools: vi.fn(),
	validateTemplates: vi.fn(),
	resolvePrev: vi.fn(),
	resolveLast: vi.fn(),
	getGlobalConfigs: vi.fn(),
	setLastVibeMode: vi.fn(),
	getCodeAgentConfig: vi.fn(),
	getSandboxId: vi.fn(),
	get302BaseUrl: vi.fn(),
	ssoHandle: vi.fn(),
	batchUpload: vi.fn(),
}));

vi.mock("ai", async (importOriginal) => {
	const actual = await importOriginal<typeof import("ai")>();
	return {
		...actual,
		generateText: aiMocks.generateText,
		ToolLoopAgent: aiMocks.MockAgent,
	};
});

vi.mock("@ai-sdk/openai", () => ({ createOpenAI: providerMocks.createOpenAI }));
vi.mock("@ai-sdk/anthropic", () => ({ createAnthropic: providerMocks.createAnthropic }));
vi.mock("@ai-sdk/google", () => ({
	createGoogleGenerativeAI: providerMocks.createGoogleGenerativeAI,
}));
vi.mock("@ai-sdk/openai-compatible", () => ({
	createOpenAICompatible: providerMocks.createOpenAICompatible,
}));
vi.mock("@302ai/ai-sdk", () => ({ createAI302: providerMocks.createAI302 }));

vi.mock("@shared/logger", () => ({
	createLogger: (category: string) => {
		const push = (level: string, message: string, args: unknown[]) =>
			aiMocks.logs.push({ level, category, message, args });
		return {
			debug: (message: string, ...args: unknown[]) => push("debug", message, args),
			info: (message: string, ...args: unknown[]) => push("info", message, args),
			warn: (message: string, ...args: unknown[]) => push("warn", message, args),
			error: (message: string, ...args: unknown[]) => push("error", message, args),
			fatal: (message: string, ...args: unknown[]) => push("fatal", message, args),
		};
	},
	initMainProcessLogger: vi.fn(),
}));

vi.mock("../../utils/proxy-helper", () => ({
	createProxyFetch: serviceMocks.createProxyFetch,
}));

vi.mock("../../services/storage-service", () => ({
	storageService: { getItemInternal: serviceMocks.storageGetItem },
}));

vi.mock("../../services/mcp-service", () => ({
	mcpService: { getToolsFromServerIds: serviceMocks.getMcpTools },
}));

vi.mock("../../services/chat-parameters-service", () => ({
	chatParametersService: {
		validateUserPromptTemplateVariables: serviceMocks.validateTemplates,
		resolvePrevUserMsgsByUserPromptTemp: serviceMocks.resolvePrev,
		resolveLastUserTextByUserPromptTemp: serviceMocks.resolveLast,
	},
}));

vi.mock("../../services/code-agent-service", () => ({
	codeAgentService: {
		getCodeAgentConfig: serviceMocks.getCodeAgentConfig,
		getClaudeCodeSandboxId: serviceMocks.getSandboxId,
	},
}));

vi.mock("../../services/storage-service/code-agent/code-agent-storage", () => ({
	codeAgentGlobalConfigsStorage: {
		getGlobalConfigs: serviceMocks.getGlobalConfigs,
		setLastVibeMode: serviceMocks.setLastVibeMode,
	},
}));

vi.mock("../../services/storage-service/provider-storage", () => ({
	providerStorage: { get302AIBaseUrl: serviceMocks.get302BaseUrl },
}));

vi.mock("../../services/sso-service", () => ({
	ssoService: { handleSsoCallbackFromServer: serviceMocks.ssoHandle },
}));

vi.mock("../../apis/code-agent", () => ({
	batchUploadFile: serviceMocks.batchUpload,
}));

import { createApp } from "../router";

const app = createApp();

interface LanguageModelStub {
	specificationVersion: "v3";
	provider: string;
	modelId: string;
	supportedUrls: Record<string, RegExp[]>;
	doGenerate: ReturnType<typeof vi.fn>;
	doStream: ReturnType<typeof vi.fn>;
	options?: unknown;
}

function makeLanguageModel(
	provider: string,
	modelId: string,
	options?: unknown,
): LanguageModelStub {
	return {
		specificationVersion: "v3",
		provider,
		modelId,
		supportedUrls: {},
		doGenerate: vi.fn(),
		doStream: vi.fn(),
		options,
	};
}

function installProviderImplementations(): void {
	providerMocks.createOpenAI.mockImplementation((options: unknown) => ({
		chat: (modelId: string) => makeLanguageModel("openai", modelId, options),
	}));
	providerMocks.createAnthropic.mockImplementation((options: unknown) => ({
		chat: (modelId: string) => makeLanguageModel("anthropic", modelId, options),
	}));
	providerMocks.createGoogleGenerativeAI.mockImplementation((options: unknown) => ({
		chat: (modelId: string) => makeLanguageModel("google", modelId, options),
	}));
	providerMocks.createOpenAICompatible.mockImplementation((options: unknown) => ({
		chatModel: (modelId: string) => makeLanguageModel("302ai-compatible", modelId, options),
	}));
	providerMocks.createAI302.mockImplementation((options: unknown) => ({
		chatModel: (modelId: string, modelOptions?: unknown) =>
			makeLanguageModel("302ai", modelId, { options, modelOptions }),
	}));
}

function chatBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		model: "gpt-4o",
		apiKey: "sk-test-secret-123456",
		messages: [makeUIMessage("hello")],
		threadId: "thread-1",
		...overrides,
	};
}

async function post(path: string, body: unknown): Promise<Response> {
	return app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function agentSettings(index = 0): Record<string, unknown> {
	return (aiMocks.agents[index]?.settings ?? {}) as Record<string, unknown>;
}

beforeEach(() => {
	vi.clearAllMocks();
	aiMocks.logs.length = 0;
	aiMocks.agents.length = 0;
	aiMocks.state.streamError = null;
	aiMocks.generateText.mockResolvedValue({ text: "mock-generated-text", finishReason: "stop" });

	installProviderImplementations();

	serviceMocks.createProxyFetch.mockResolvedValue(
		serviceMocks.fetchMock as unknown as typeof fetch,
	);
	serviceMocks.storageGetItem.mockResolvedValue([]);
	serviceMocks.getMcpTools.mockResolvedValue({});
	serviceMocks.validateTemplates.mockResolvedValue(false);
	serviceMocks.resolvePrev.mockResolvedValue([]);
	serviceMocks.resolveLast.mockImplementation(
		async (_thread: string, message: unknown) => message,
	);
	serviceMocks.getGlobalConfigs.mockResolvedValue({
		data: { lastVibeMode: "remote", lastAgentId: "claude-code" },
	});
	serviceMocks.setLastVibeMode.mockResolvedValue(undefined);
	serviceMocks.getCodeAgentConfig.mockResolvedValue({
		data: { type: "local", currentAgentId: "claude-code" },
	});
	serviceMocks.getSandboxId.mockResolvedValue({ sandboxId: "sandbox-1" });
	serviceMocks.get302BaseUrl.mockResolvedValue("https://api.302ai.com/v1");
	serviceMocks.ssoHandle.mockReturnValue(undefined);
	serviceMocks.batchUpload.mockResolvedValue({ success: true, result: [] });
});

describe("chat routes", () => {
	it("forwards OpenAI requests and maps sampling parameters", async () => {
		const response = await post(
			"/chat/openai",
			chatBody({
				temperature: 0.3,
				topP: 0.9,
				maxTokens: 123,
				frequencyPenalty: 0.1,
				presencePenalty: 0.2,
				systemPrompt: "be nice",
			}),
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
		expect(await response.text()).toContain("mock-response-text");
		expect(providerMocks.createOpenAI).toHaveBeenCalledWith(
			expect.objectContaining({
				apiKey: "sk-test-secret-123456",
				baseURL: "https://api.openai.com/v1",
			}),
		);
		expect(agentSettings()).toMatchObject({
			temperature: 0.3,
			topP: 0.9,
			maxOutputTokens: 123,
			frequencyPenalty: 0.1,
			presencePenalty: 0.2,
			instructions: "be nice",
		});
	});

	it("forwards Anthropic and Gemini requests to their providers", async () => {
		const anthropicResponse = await post(
			"/chat/anthropic",
			chatBody({ model: "claude-sonnet-4-20250514" }),
		);
		expect(anthropicResponse.status).toBe(200);
		expect(providerMocks.createAnthropic).toHaveBeenCalledWith(
			expect.objectContaining({ apiKey: "sk-test-secret-123456" }),
		);

		const geminiResponse = await post(
			"/chat/gemini",
			chatBody({ model: "gemini-2.0-flash-exp" }),
		);
		expect(geminiResponse.status).toBe(200);
		expect(providerMocks.createGoogleGenerativeAI).toHaveBeenCalledWith(
			expect.objectContaining({ apiKey: "sk-test-secret-123456" }),
		);
	});

	it("routes 302.AI non-Claude models through the generic protocol and provider options", async () => {
		const response = await post(
			"/chat/302ai",
			chatBody({
				model: "deepseek-chat",
				isThinkingActive: true,
				isOnlineSearchActive: true,
				searchProvider: "tavily",
				autoParseUrl: true,
				isOCRActive: true,
				reasoningEffort: "high",
			}),
		);

		expect(response.status).toBe(200);
		expect(providerMocks.createAI302).toHaveBeenCalledTimes(1);
		expect(providerMocks.createAnthropic).not.toHaveBeenCalled();

		const factoryOptions = providerMocks.createAI302.mock.calls[0]?.[0] as Record<
			string,
			unknown
		>;
		expect(factoryOptions).toMatchObject({
			baseURL: "https://api.302ai.com/v1",
			apiKey: "sk-test-secret-123456",
		});
		expect(typeof factoryOptions.fetch).toBe("function");

		expect(agentSettings().providerOptions).toEqual({
			"302": {
				"file-parse": true,
				fusion: true,
				"web-search": true,
				"search-service": "tavily",
				ocr_model: "gpt-4o-mini",
				reasoning_effort: "high",
			},
		});
	});

	it("routes 302.AI Claude models through the native Anthropic protocol", async () => {
		const response = await post("/chat/302ai", chatBody({ model: "claude-sonnet-4-20250514" }));

		expect(response.status).toBe(200);
		expect(providerMocks.createAnthropic).toHaveBeenCalledTimes(1);
		expect(providerMocks.createAI302).not.toHaveBeenCalled();
		expect(providerMocks.createAnthropic).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: "https://api.302ai.com/v1",
				apiKey: "sk-test-secret-123456",
			}),
		);
		expect(agentSettings().maxOutputTokens).toBe(64000);

		const overridden = await post(
			"/chat/302ai",
			chatBody({ model: "claude-sonnet-4-20250514", maxTokens: 500 }),
		);
		expect(overridden.status).toBe(200);
		expect(agentSettings(1).maxOutputTokens).toBe(500);
	});

	it("uses generateText for non-streaming models", async () => {
		const response = await post(
			"/chat/openai",
			chatBody({ model: "dall-e-3", temperature: 0.5 }),
		);
		const body = await response.text();

		expect(response.status).toBe(200);
		expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
		expect(body).toContain("mock-generated-text");
		expect(body).toContain('"finishReason":"stop"');
		expect(body).toContain("data: [DONE]");
		expect(aiMocks.generateText).toHaveBeenCalledWith(
			expect.objectContaining({ temperature: 0.5 }),
		);
	});

	it("reports non-streaming generation failures inside the SSE stream", async () => {
		aiMocks.generateText.mockRejectedValueOnce(new Error("upstream down"));

		const response = await post("/chat/openai", chatBody({ model: "dall-e-3" }));
		const body = await response.text();

		expect(response.status).toBe(200);
		expect(body).toContain("upstream down");
		expect(body).toContain('"finishReason":"error"');
	});

	it("returns 500 when the streaming agent fails", async () => {
		aiMocks.state.streamError = new Error("agent failure");

		const response = await post("/chat/openai", chatBody());

		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({
			error: "Failed to process chat request",
			code: "UPSTREAM_ERROR",
		});
	});

	it("loads MCP tools and tolerates MCP failures", async () => {
		serviceMocks.storageGetItem.mockResolvedValueOnce([
			{ id: "server-1", enabled: true, name: "server" },
		]);
		serviceMocks.getMcpTools.mockResolvedValueOnce({
			"tool__server-1": { description: "x" },
		});

		const withTools = await post(
			"/chat/openai",
			chatBody({ isMCPActive: true, mcpServerIds: ["server-1"] }),
		);
		expect(withTools.status).toBe(200);
		expect(agentSettings().tools).toEqual({
			"tool__server-1": { description: "x" },
		});

		serviceMocks.storageGetItem.mockRejectedValueOnce(new Error("storage unavailable"));
		const withoutTools = await post(
			"/chat/openai",
			chatBody({ isMCPActive: true, mcpServerIds: ["server-1"] }),
		);
		expect(withoutTools.status).toBe(200);
		expect(agentSettings(1).tools).toBeUndefined();
	});

	it("rejects requests without a messages array", async () => {
		const response = await post("/chat/openai", { model: "gpt-4o" });
		expect(response.status).toBe(400);
	});

	it("returns the unified error protocol for malformed JSON", async () => {
		const response = await app.request("/chat/openai", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{not-json",
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			error: "Request body must be valid JSON",
			code: "INVALID_JSON",
		});
	});

	it("rejects out-of-range sampling parameters with field details", async () => {
		const response = await post(
			"/chat/openai",
			chatBody({ temperature: 3, topP: 1.5, maxTokens: 0 }),
		);

		expect(response.status).toBe(400);
		const body = (await response.json()) as {
			error: string;
			code: string;
			details: Array<{ path: string }>;
		};
		expect(body).toMatchObject({
			error: "Invalid request body",
			code: "INVALID_REQUEST",
		});
		expect(body.details.map((detail) => detail.path)).toEqual(
			expect.arrayContaining(["temperature", "topP", "maxTokens"]),
		);
	});

	it("rejects chat requests without a threadId", async () => {
		const body = chatBody();
		delete body.threadId;
		const response = await post("/chat/openai", body);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: "INVALID_REQUEST",
			details: [expect.objectContaining({ path: "threadId" })],
		});
	});

	it("omits reasoning_effort when disabled", async () => {
		await post("/chat/302ai", chatBody({ reasoningEffort: "off" }));

		const options = agentSettings().providerOptions as {
			"302": Record<string, unknown>;
		};
		expect(options["302"]).not.toHaveProperty("reasoning_effort");
	});
});

describe("302.AI code agent route", () => {
	function codeAgentBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			model: "claude-sonnet-4-5-20250929",
			apiKey: "sk-code-agent-secret-9876",
			messages: [makeUIMessage("build it")],
			threadId: "thread-code",
			sessionId: "session-1",
			sandboxName: "sandbox",
			...overrides,
		};
	}

	const upstreamSSE = [
		'data: {"type":"stream_event","event":{"type":"message_start","message":{"id":"msg-1","role":"assistant"}}}\n\n',
		'data: {"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text"}}}\n\n',
		'data: {"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"building"}}}\n\n',
		'data: {"type":"stream_event","event":{"type":"content_block_stop","index":0}}\n\n',
		'data: {"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"}}}\n\n',
		"data: [DONE]\n\n",
	];

	it("proxies the request and preserves the optimistic start event", async () => {
		serviceMocks.fetchMock.mockResolvedValueOnce(createSSEResponse(upstreamSSE));

		const response = await post("/chat/302ai-code-agent", codeAgentBody());
		const body = await response.text();

		expect(response.status).toBe(200);
		expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
		expect(body).toContain('"provider":"302ai-code-agent"');
		expect(body).toContain('"delta":"building"');
		expect(body.match(/data: \[DONE\]/g)).toHaveLength(1);

		const [url, init] = serviceMocks.fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.302ai.com/v1/chat/completions");
		expect((init as RequestInit).headers).toMatchObject({
			Authorization: "Bearer sk-code-agent-secret-9876",
		});
		expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({
			model: "claude-sonnet-4-5-20250929",
			session_id: "session-1",
		});
	});

	it("surfaces upstream HTTP errors as an SSE error without throwing", async () => {
		serviceMocks.fetchMock.mockResolvedValueOnce(
			new Response("upstream refused the key", { status: 401, statusText: "Unauthorized" }),
		);

		const response = await post("/chat/302ai-code-agent", codeAgentBody());
		const body = await response.text();

		expect(response.status).toBe(200);
		expect(body).toContain("upstream refused the key");
		expect(body).toContain('"finishReason":"error"');
	});

	it("never logs the API key or Authorization header", async () => {
		serviceMocks.fetchMock.mockResolvedValueOnce(createSSEResponse(upstreamSSE));

		await post("/chat/302ai-code-agent", codeAgentBody());
		const serializedLogs = JSON.stringify(aiMocks.logs);

		expect(serializedLogs).not.toContain("sk-code-agent-secret-9876");
		expect(serializedLogs).not.toContain("Bearer sk-code-agent-secret-9876");
	});
});

describe("auxiliary routes", () => {
	function auxiliaryBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			model: "gpt-4o",
			apiKey: "sk-aux-secret-123456",
			providerType: "openai",
			messages: [makeUIMessage("hello")],
			...overrides,
		};
	}

	it("parses titles wrapped in thinking and Markdown fences", async () => {
		aiMocks.generateText.mockResolvedValueOnce({
			text: '```json\n{"title":"Fenced title","summary":"Fenced summary"}\n```',
			finishReason: "stop",
		});

		const response = await post("/generate-title", auxiliaryBody());
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			title: "Fenced title",
			summary: "Fenced summary",
		});
	});

	it("uses the native Anthropic client for 302.AI Claude titles", async () => {
		aiMocks.generateText.mockResolvedValueOnce({
			text: '{"title":"T","summary":"S"}',
			finishReason: "stop",
		});

		const response = await post(
			"/generate-title",
			auxiliaryBody({ providerType: "302ai", model: "claude-3-5-sonnet" }),
		);

		expect(response.status).toBe(200);
		expect(providerMocks.createAnthropic).toHaveBeenCalled();
		expect(providerMocks.createOpenAICompatible).not.toHaveBeenCalled();
	});

	it("parses context summaries and falls back to raw text", async () => {
		aiMocks.generateText.mockResolvedValueOnce({
			text: '```json\n{"summary":"A summary"}\n```',
			finishReason: "stop",
		});
		const parsed = await post("/generate-context-summary", auxiliaryBody());
		expect(await parsed.json()).toEqual({ summary: "A summary" });

		aiMocks.generateText.mockResolvedValueOnce({
			text: "<thinking>hidden</thinking>raw summary",
			finishReason: "stop",
		});
		const fallback = await post("/generate-context-summary", auxiliaryBody());
		expect(await fallback.json()).toEqual({ summary: "raw summary" });
	});

	it("parses suggestion arrays and rejects malformed shapes", async () => {
		aiMocks.generateText.mockResolvedValueOnce({
			text: '```json\n["one","two","three","four"]\n```',
			finishReason: "stop",
		});
		const response = await post(
			"/generate-suggestions",
			auxiliaryBody({ count: 3, language: "en" }),
		);
		expect(await response.json()).toEqual({ suggestions: ["one", "two", "three"] });

		aiMocks.generateText.mockResolvedValueOnce({
			text: '{"not":"an array"}',
			finishReason: "stop",
		});
		const invalidShape = await post("/generate-suggestions", auxiliaryBody());
		expect(invalidShape.status).toBe(500);
		expect(await invalidShape.json()).toMatchObject({
			error: "Invalid suggestions format",
			code: "PARSE_FAILED",
		});

		aiMocks.generateText.mockResolvedValueOnce({
			text: "not json at all",
			finishReason: "stop",
		});
		const invalidJson = await post("/generate-suggestions", auxiliaryBody());
		expect(invalidJson.status).toBe(500);
		expect(await invalidJson.json()).toMatchObject({
			error: "Failed to parse suggestions",
			code: "PARSE_FAILED",
		});
	});

	it("parses task decomposition and rejects invalid JSON", async () => {
		aiMocks.generateText.mockResolvedValueOnce({
			text: '```json\n{"tasks":[{"id":"1","content":"do it"}]}\n```',
			finishReason: "stop",
		});
		const response = await post(
			"/decompose-tasks",
			auxiliaryBody({ requirement: "build a thing", count: 2 }),
		);
		expect(await response.json()).toEqual({
			tasks: [{ id: "1", content: "do it" }],
		});

		aiMocks.generateText.mockResolvedValueOnce({
			text: "not json",
			finishReason: "stop",
		});
		const invalid = await post(
			"/decompose-tasks",
			auxiliaryBody({ requirement: "build a thing" }),
		);
		expect(invalid.status).toBe(500);
		expect(await invalid.json()).toMatchObject({
			error: "Failed to decompose tasks",
			code: "PARSE_FAILED",
		});
	});

	it("rejects unsupported provider types", async () => {
		const response = await post(
			"/generate-title",
			auxiliaryBody({ providerType: "unknown-provider" }),
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: "Invalid request body",
			code: "INVALID_REQUEST",
			details: [expect.objectContaining({ path: "providerType" })],
		});
	});

	it("rejects out-of-range generation counts", async () => {
		const response = await post("/generate-suggestions", auxiliaryBody({ count: 0 }));

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: "INVALID_REQUEST",
			details: [expect.objectContaining({ path: "count" })],
		});
	});
});

describe("SSO callback routes", () => {
	it("handles the path-based language callback", async () => {
		const response = await app.request("/sso/callback/zh?apikey=abc123");
		const html = await response.text();

		expect(response.status).toBe(200);
		expect(html).toContain("登录成功");
		expect(serviceMocks.ssoHandle).toHaveBeenCalledWith("abc123");
	});

	it("handles malformed legacy query parameters", async () => {
		const response = await app.request("/sso/callback?lang=zh?apikey=xyz789");
		const html = await response.text();

		expect(html).toContain("登录成功");
		expect(serviceMocks.ssoHandle).toHaveBeenCalledWith("xyz789");
	});

	it("renders a failure page when the API key is missing", async () => {
		const pathResponse = await app.request("/sso/callback/zh");
		expect(await pathResponse.text()).toContain("登录失败");

		const legacyResponse = await app.request("/sso/callback");
		expect(await legacyResponse.text()).toContain("登录失败");
		expect(serviceMocks.ssoHandle).not.toHaveBeenCalled();
	});
});

describe("log redaction", () => {
	it("never writes the chat API key or an Authorization value to logs", async () => {
		await post("/chat/302ai", chatBody({ isThinkingActive: true }));
		const serializedLogs = JSON.stringify(aiMocks.logs);

		expect(serializedLogs).not.toContain("sk-test-secret-123456");
		expect(serializedLogs).not.toContain("Bearer sk-test-secret-123456");
		expect(serializedLogs).toContain("302ai");
	});

	it("keeps provider/model context in logs", async () => {
		await post("/chat/openai", chatBody({ model: "gpt-4o-mini" }));

		expect(aiMocks.logs.some((entry) => entry.message.includes("openai"))).toBe(true);
		const serializedLogs = JSON.stringify(aiMocks.logs);
		expect(serializedLogs).toContain("gpt-4o-mini");
	});
});

describe("SSE payload protocol", () => {
	it("emits the UI message stream marker and parseable events", async () => {
		const response = await post("/chat/openai", chatBody());
		const body = await response.text();
		const payloads = parseSSEPayloads(body);

		expect(payloads).toContainEqual(expect.objectContaining({ type: "start" }));
		expect(payloads).toContainEqual(
			expect.objectContaining({ type: "text-delta", delta: "mock-response-text" }),
		);
	});
});
