import { createLogger } from "@shared/logger";
import type { ModelProvider } from "@shared/storage/provider";
import type { Model } from "@shared/types";
import { fetchJsonWithRetry } from "./request";

const logger = createLogger("apis");

const TASK_DECOMPOSE_TIMEOUT_MS = 300_000;
const TASK_DECOMPOSE_RETRIES = 3;

export interface DecomposeTaskRequest {
	requirement: string;
	count: number;
	model: string;
	apiKey?: string;
	baseUrl?: string;
	providerType: "302ai" | "openai" | "anthropic" | "gemini";
}

export interface DecomposeTaskResponse {
	tasks: Array<{
		id: string;
		content: string;
		acceptance_criteria?: string;
		dependencies?: string[];
	}>;
}

export async function decomposeTasks(
	requirement: string,
	count: number,
	model: Model,
	provider: ModelProvider | undefined,
	serverPort?: number,
	abortSignal?: AbortSignal,
): Promise<string[]> {
	const port = serverPort ?? 8089;

	logger.debug("[TaskDecomposer] Starting task decomposition with model:", model.id);

	try {
		const data = await fetchJsonWithRetry<DecomposeTaskResponse>(
			`http://localhost:${port}/decompose-tasks`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					requirement,
					count,
					model: model.id,
					apiKey: provider?.apiKey,
					baseUrl: provider?.baseUrl,
					providerType: provider?.apiType || "openai",
				} satisfies DecomposeTaskRequest),
				signal: abortSignal,
			},
			{
				signal: abortSignal,
				timeoutMs: TASK_DECOMPOSE_TIMEOUT_MS,
				retries: TASK_DECOMPOSE_RETRIES,
				retryDelayMs: 500,
			},
		);

		logger.debug("[TaskDecomposer] Received response:", data);

		if (!data || !Array.isArray(data.tasks)) {
			logger.error("[TaskDecomposer] Invalid response format:", data);
			return [];
		}

		const taskContents = data.tasks.flatMap((task): string[] =>
			task && typeof task.content === "string" ? [task.content] : [],
		);
		logger.info("[TaskDecomposer] Decomposed tasks:", taskContents);

		return taskContents;
	} catch (error) {
		logger.error("[TaskDecomposer] Error during task decomposition:", error);
		throw error;
	}
}
