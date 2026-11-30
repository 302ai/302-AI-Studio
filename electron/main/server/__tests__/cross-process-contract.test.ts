import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeUIMessage } from "./test-helpers";

const aiMocks = vi.hoisted(() => {
	const logs: Array<{ level: string; message: string; args: unknown[] }> = [];
	const agents: Array<{ settings: unknown }> = [];
	const generateText = vi.fn();

	function createChunkStream(): ReadableStream<unknown> {
		return new ReadableStream<unknown>({
			start(controller) {
				for (const chunk of [
					{ type: "start", messageId: "cross-message" },
					{ type: "text-start", id: "text-1" },
					{ type: "text-delta", id: "text-1", delta: "cross-process-answer" },
					{ type: "text-end", id: "text-1" },
					{ type: "finish" },
				]) {
					controller.enqueue(chunk);
				}
				controller.close();
			},
		});
	}

	class MockAgent {
		constructor(settings: unknown) {
			agents.push({ settings });
		}

		async stream(): Promise<{ toUIMessageStream: () => ReadableStream<unknown> }> {
			return { toUIMessageStream: () => createChunkStream() };
		}
	}

	return { logs, agents, generateText, MockAgent };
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

function fakeModel(provider: string, modelId: string, options?: unknown) {
	return {
		specificationVersion: "v3" as const,
		provider,
		modelId,
		supportedUrls: {},
		doGenerate: vi.fn(),
		doStream: vi.fn(),
		options,
	};
}

vi.mock("@ai-sdk/openai", () => ({
	createOpenAI: (options: unknown) =>
		providerMocks.createOpenAI(options) ?? {
			chat: (modelId: string) => fakeModel("openai", modelId, options),
		},
}));
vi.mock("@ai-sdk/anthropic", () => ({
	createAnthropic: (options: unknown) =>
		providerMocks.createAnthropic(options) ?? {
			chat: (modelId: string) => fakeModel("anthropic", modelId, options),
		},
}));
vi.mock("@ai-sdk/google", () => ({
	createGoogleGenerativeAI: (options: unknown) =>
		providerMocks.createGoogleGenerativeAI(options) ?? {
			chat: (modelId: string) => fakeModel("google", modelId, options),
		},
}));
vi.mock("@ai-sdk/openai-compatible", () => ({
	createOpenAICompatible: (options: unknown) =>
		providerMocks.createOpenAICompatible(options) ?? {
			chatModel: (modelId: string) => fakeModel("compatible", modelId, options),
		},
}));
vi.mock("@302ai/ai-sdk", () => ({
	createAI302: (options: unknown) =>
		providerMocks.createAI302(options) ?? {
			chatModel: (modelId: string) => fakeModel("302ai", modelId, options),
		},
}));

vi.mock("@shared/logger", () => ({
	createLogger: (_category: string) => {
		const push = (level: string, message: string, args: unknown[]) =>
			aiMocks.logs.push({ level, message, args });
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

import { createUIStreamInterceptFetch } from "$lib/transport/dynamic-chat-transport";
import { generateTitle } from "$lib/api/title-generation";
import type { ChatMessage } from "$lib/types/chat";
import type { ModelProvider } from "@shared/storage/provider";
import type { Model } from "@shared/types";
import { Hono } from "hono";
import { createApp } from "../router";

const app = createApp();

async function honoFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
	const parsed = new URL(url);
	return app.request(`${parsed.pathname}${parsed.search}`, init);
}

function chatBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		model: "gpt-4o",
		apiKey: "sk-cross-process-secret",
		messages: [makeUIMessage("hello")],
		threadId: "cross-thread",
		isMCPActive: true,
		mcpServerIds: ["mcp-1"],
		systemPrompt: "be helpful",
		...overrides,
	};
}

const model: Model = {
	id: "gpt-4o",
	name: "GPT",
	remark: "",
	providerId: "provider-1",
	capabilities: new Set(),
	type: "language",
	custom: false,
	enabled: true,
	collected: false,
	isFeatured: false,
};

const provider: ModelProvider = {
	id: "provider-1",
	name: "Provider",
	apiType: "openai",
	apiKey: "sk-cross-process-secret",
	baseUrl: "https://api.example.com/v1",
	enabled: true,
	status: "connected",
	websites: {
		official: "",
		apiKey: "",
		docs: "",
		models: "",
		defaultBaseUrl: "",
	},
};

beforeEach(() => {
	vi.clearAllMocks();
	aiMocks.logs.length = 0;
	aiMocks.agents.length = 0;
	aiMocks.generateText.mockResolvedValue({
		text: '{"title":"Cross Title","summary":"Cross Summary"}',
		finishReason: "stop",
	});

	providerMocks.createOpenAI.mockImplementation((options: unknown) => ({
		chat: (modelId: string) => fakeModel("openai", modelId, options),
	}));
	providerMocks.createAnthropic.mockImplementation((options: unknown) => ({
		chat: (modelId: string) => fakeModel("anthropic", modelId, options),
	}));
	providerMocks.createGoogleGenerativeAI.mockImplementation((options: unknown) => ({
		chat: (modelId: string) => fakeModel("google", modelId, options),
	}));
	providerMocks.createOpenAICompatible.mockImplementation((options: unknown) => ({
		chatModel: (modelId: string) => fakeModel("compatible", modelId, options),
	}));
	providerMocks.createAI302.mockImplementation((options: unknown) => ({
		chatModel: (modelId: string) => fakeModel("302ai", modelId, options),
	}));

	serviceMocks.createProxyFetch.mockResolvedValue(
		serviceMocks.fetchMock as unknown as typeof fetch,
	);
	serviceMocks.storageGetItem.mockResolvedValue([{ id: "mcp-1", name: "MCP", enabled: true }]);
	serviceMocks.getMcpTools.mockResolvedValue({
		"search__mcp-1": { description: "search" },
	});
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
});

describe("renderer transport -> Hono -> mocked upstream", () => {
	it("forwards the request, MCP tools and streams the SSE response", async () => {
		const transportFetch = createUIStreamInterceptFetch(honoFetch);
		const response = await transportFetch("http://localhost:8089/chat/openai", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(chatBody()),
		});
		const body = await response.text();

		expect(response.status).toBe(200);
		expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
		expect(body).toContain("cross-process-answer");
		expect(body).toContain("[DONE]");

		const settings = aiMocks.agents[0]?.settings as {
			tools?: Record<string, unknown>;
			instructions?: string;
		};
		expect(settings.tools).toEqual({ "search__mcp-1": { description: "search" } });
		expect(settings.instructions).toBe("be helpful");
		expect(providerMocks.createOpenAI).toHaveBeenCalledWith(
			expect.objectContaining({ apiKey: "sk-cross-process-secret" }),
		);
		expect(JSON.stringify(aiMocks.logs)).not.toContain("sk-cross-process-secret");
	});

	it("propagates unified validation errors through the transport", async () => {
		const transportFetch = createUIStreamInterceptFetch(honoFetch);
		const response = await transportFetch("http://localhost:8089/chat/openai", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(chatBody({ temperature: 9 })),
		});

		expect(response.status).toBe(400);
		expect(await response.text()).toContain('"code":"INVALID_REQUEST"');
	});

	it("drives the renderer generation client through the same Hono app", async () => {
		vi.stubGlobal("fetch", honoFetch);
		const messages: ChatMessage[] = [
			{ id: "m1", role: "user", parts: [{ type: "text", text: "hello" }] },
		];

		const result = await generateTitle(messages, model, provider, 8089);

		expect(result).toEqual({ title: "Cross Title", summary: "Cross Summary" });
		expect(aiMocks.generateText).toHaveBeenCalledTimes(1);
	});

	it("cleans up an aborted stream", async () => {
		const streamApp = new Hono();
		streamApp.get(
			"/stream",
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode('data: {"type":"start"}\n\n'),
							);
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const streamFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			return streamApp.request(new URL(url).pathname, init);
		};
		const intercepted = createUIStreamInterceptFetch(streamFetch);
		const controller = new AbortController();
		const response = await intercepted("http://localhost/stream", {
			signal: controller.signal,
		});
		const reader = response.body?.getReader();
		await reader?.read();
		controller.abort();

		let text = "";
		while (reader) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			text += new TextDecoder().decode(value);
		}
		expect(typeof text).toBe("string");
	});
});
