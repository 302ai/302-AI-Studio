import { parseModelCapabilities } from "$lib/utils/model-capabilities.js";
import type { Model, ModelProvider } from "@shared/types";
import { fetchJson, isAbortError } from "./request";

const MODELS_TIMEOUT_MS = 30_000;

/**
 * Model API interface functions
 * These functions fetch model lists from different provider APIs based on their configuration
 */

export interface ModelApiResponse<T = unknown> {
	success: boolean;
	data?: T;
	error?: string;
}

export interface ModelListResponse {
	models: Model[];
	total: number;
}

/**
 * Get the models endpoint URL based on provider configuration
 */
function getModelsEndpoint(provider: ModelProvider): string {
	const baseUrl = provider.baseUrl.replace(/\/$/, "");

	switch (provider.apiType.toLowerCase()) {
		case "openai":
		case "302ai":
			if (baseUrl.endsWith("/v1")) {
				return `${baseUrl}/models?llm=1&include_custom_models=1`;
			}
			return `${baseUrl}/v1/models?llm=1`;
		case "anthropic":
			if (baseUrl.endsWith("/v1")) {
				return `${baseUrl}/models`;
			}
			return `${baseUrl}/v1/models`;
		case "gemini":
		case "google":
			return `${baseUrl}/v1beta/models`;
		default:
			if (baseUrl.endsWith("/v1")) {
				return `${baseUrl}/models`;
			}
			return `${baseUrl}/v1/models`;
	}
}

/**
 * Get request headers based on provider configuration
 */
function getRequestHeaders(provider: ModelProvider): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};

	switch (provider.apiType.toLowerCase()) {
		case "openai":
		case "302ai":
		default:
			headers["Authorization"] = `Bearer ${provider.apiKey}`;
			break;
		case "anthropic":
			headers["x-api-key"] = provider.apiKey;
			headers["anthropic-version"] = "2023-06-01";
			break;
		case "gemini":
		case "google":
			break;
	}

	return headers;
}

/**
 * Parse models response based on provider type
 */
function parseModelsResponse(provider: ModelProvider, data: unknown): Model[] {
	if (!data || typeof data !== "object") {
		return [];
	}

	const payload = data as { data?: unknown; models?: unknown };
	const providerType = provider.apiType.toLowerCase();
	const source =
		providerType === "gemini" || providerType === "google" ? payload.models : payload.data;
	const items: unknown[] = Array.isArray(source) ? source : [];

	return items.flatMap((item): Model[] => {
		if (!item || typeof item !== "object") {
			return [];
		}

		const record = item as Record<string, unknown>;
		const rawName =
			providerType === "gemini" || providerType === "google"
				? typeof record.name === "string"
					? record.name.replace("models/", "")
					: ""
				: typeof record.id === "string"
					? record.id
					: "";

		if (!rawName) {
			return [];
		}

		const capabilities = parseModelCapabilities(rawName);
		const isAddedByUser = record.is_custom_model === true;

		return [
			{
				id: rawName,
				name: rawName,
				remark: "",
				providerId: provider.id,
				capabilities,
				type: "language" as const,
				custom: false,
				enabled: true,
				collected: false,
				isFeatured: record.is_featured === true,
				isAddedByUser,
				is_custom_model: record.is_custom_model === true,
				openai_compatible: record.openai_compatible !== false,
			},
		];
	});
}

/**
 * Get models for a specific provider based on its configuration
 */
export async function getModelsByProvider(
	provider: ModelProvider,
	signal?: AbortSignal,
): Promise<ModelApiResponse<ModelListResponse>> {
	try {
		const endpoint = getModelsEndpoint(provider);
		let url = endpoint;
		if (
			provider.apiType.toLowerCase() === "gemini" ||
			provider.apiType.toLowerCase() === "google"
		) {
			url += `?key=${encodeURIComponent(provider.apiKey)}`;
		}

		const headers = getRequestHeaders(provider);
		const data = await fetchJson<unknown>(
			url,
			{
				method: "GET",
				headers,
				signal,
			},
			{ signal, timeoutMs: MODELS_TIMEOUT_MS },
		);
		const models = parseModelsResponse(provider, data);

		return {
			success: true,
			data: {
				models,
				total: models.length,
			},
		};
	} catch (error) {
		if (signal?.aborted || isAbortError(error)) {
			throw error;
		}
		return {
			success: false,
			error: error instanceof Error ? error.message : "Failed to fetch models",
		};
	}
}

/**
 * Get all models from all enabled providers
 */
export async function getAllModels(
	providers: ModelProvider[],
	signal?: AbortSignal,
): Promise<ModelApiResponse<ModelListResponse>> {
	try {
		const enabledProviders = providers.filter((p) => p.enabled);
		const modelPromises = enabledProviders.map((provider) =>
			getModelsByProvider(provider, signal),
		);

		const results = await Promise.allSettled(modelPromises);
		if (signal?.aborted) {
			throw new DOMException("Aborted", "AbortError");
		}

		const allModels: Model[] = [];
		const errors: string[] = [];

		for (const result of results) {
			if (result.status === "fulfilled" && result.value.success && result.value.data) {
				allModels.push(...result.value.data.models);
			} else if (result.status === "fulfilled" && !result.value.success) {
				errors.push(result.value.error || "Unknown error");
			} else if (result.status === "rejected") {
				errors.push(
					result.reason instanceof Error ? result.reason.message : "Request failed",
				);
			}
		}

		return {
			success: true,
			data: {
				models: allModels,
				total: allModels.length,
			},
			error: errors.length > 0 ? `Some requests failed: ${errors.join(", ")}` : undefined,
		};
	} catch (error) {
		if (signal?.aborted || isAbortError(error)) {
			throw error;
		}
		return {
			success: false,
			error: error instanceof Error ? error.message : "Failed to fetch all models",
		};
	}
}
