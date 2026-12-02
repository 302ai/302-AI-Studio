import type { SearchProvider } from "$lib/stores/preferences-settings.state.svelte";
import type { CodeAgentType } from "@shared/storage/code-agent";
import type { ModelProvider } from "@shared/storage/provider";
import type { Skill, ThinkingBudgetType } from "@shared/types";
import type { UIMessage } from "ai";

export interface SpeedOptions {
	enabled: boolean;
	speed: "slow" | "normal" | "fast";
}

/**
 * Request body accepted by the local chat routes.
 *
 * The shape is part of the renderer/main-process contract and must remain
 * backward compatible with the existing `ChatTransport` body.
 */
export interface RouterRequestBody {
	baseUrl?: string;
	model?: string;
	apiKey?: string;
	temperature?: number;
	topP?: number;
	maxTokens?: number;
	frequencyPenalty?: number;
	presencePenalty?: number;
	isThinkingActive?: boolean;
	isOnlineSearchActive?: boolean;
	isOCRActive?: boolean;
	isMCPActive?: boolean;
	mcpServerIds?: string[];
	autoParseUrl?: boolean;
	searchProvider?: SearchProvider;
	speedOptions?: SpeedOptions;
	messages: UIMessage[];
	language?: string;
	threadId: string;
	sessionId?: string;
	systemPrompt?: string;
	mcpServers?: string[];
	sandboxName?: string;
	autoDeploy?: boolean;
	skills?: Skill[];
	isCreateSkillMode?: boolean;
	inPlanMode?: boolean;
	inTaskOrchestrationMode?: boolean;
	workspacePath?: string;
	thinkingBudget?: ThinkingBudgetType;
	reasoningEffort?: ThinkingBudgetType;
	vibeMode?: CodeAgentType;
	agentType?: number;
	contextSummary?: string;
	compressedMessageCount?: number;
}

export interface AuxiliaryRequestBase {
	model: string;
	apiKey?: string;
	baseUrl?: string;
	providerType: ModelProvider["apiType"];
}

export interface TitleGenerationRequest extends AuxiliaryRequestBase {
	messages: UIMessage[];
	previousSummary?: string;
	isFirstGeneration?: boolean;
}

export interface ContextSummaryRequest extends AuxiliaryRequestBase {
	messages: UIMessage[];
	previousSummary?: string;
	language?: string;
}

export interface SuggestionsRequest extends AuxiliaryRequestBase {
	messages: UIMessage[];
	language?: string;
	count?: number;
}

export interface TaskDecomposeRequest extends AuxiliaryRequestBase {
	requirement: string;
	count?: number;
}
