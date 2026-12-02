import { createLogger } from "@shared/logger";
import { providerStorage } from "../../services/storage-service/provider-storage";
import type { ProviderType } from "./model-factory";

const logger = createLogger("server");

/**
 * Resolve the effective base URL for a provider.
 *
 * 302.AI requests without an explicit base URL use the user's configured
 * endpoint (which also honors regional/custom deployments). Other providers
 * fall back to the constants in `constant.ts` inside the model factory.
 */
export async function resolveProviderBaseUrl(
	providerType: ProviderType,
	baseUrl?: string,
): Promise<string | undefined> {
	if (baseUrl) {
		return baseUrl;
	}
	if (providerType !== "302ai") {
		return undefined;
	}

	try {
		return await providerStorage.get302AIBaseUrl();
	} catch (error) {
		logger.warn("Failed to read the configured 302.AI base URL:", error);
		return undefined;
	}
}
