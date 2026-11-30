import { shell, type IpcMainInvokeEvent } from "electron";
import { createLogger } from "@shared/logger";
import { get302AISsoOrigin } from "@shared/utils/302ai-base-url";
import { redactString } from "../../utils/redact";

const logger = createLogger("services");

interface SsoCallbackResult {
	success: boolean;
	apiKey?: string;
	error?: string;
}

export class SsoService {
	private pendingCallback: ((apiKey: string) => void) | null = null;
	private pendingResolve: ((result: SsoCallbackResult) => void) | null = null;
	private callbackTimeout: NodeJS.Timeout | null = null;

	/**
	 * Open SSO login in external browser
	 */
	async openSsoLogin(
		_event: IpcMainInvokeEvent,
		serverPort: number,
		language: string = "zh",
		baseUrl: string = "",
	): Promise<{ success: boolean; error?: string }> {
		try {
			if (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) {
				return { success: false, error: "Invalid local server port" };
			}

			const safeLanguage = language === "en" ? "en" : "zh";
			// Derive SSO origin from the configured API base URL (api.302ai.cn -> 302ai.cn)
			const ssoOrigin = get302AISsoOrigin(baseUrl);
			// Use local server as redirect URL with language in path (not query params)
			// 302.AI will append ?apikey=... so we can't have query params in the redirect URL
			const redirectUrl = `http://localhost:${serverPort}/sso/callback/${safeLanguage}`;
			logger.debug("Using redirect URL:", redirectUrl);

			// Use 'redirecturl' (no underscore) as per 302.AI SSO API
			const params = new URLSearchParams({
				app: "302 AI Studio",
				name: "302 AI Studio",
				icon: "https://file.302.ai/gpt/imgs/5b36b96aaa052387fb3ccec2a063fe1e.png",
				weburl: `${ssoOrigin}/`,
				redirecturl: redirectUrl,
			});

			const ssoUrl = `${ssoOrigin}/sso/login?${params.toString()}`;
			logger.debug("Opening SSO URL:", redactString(ssoUrl));
			await shell.openExternal(ssoUrl);

			return { success: true };
		} catch (error) {
			logger.error("Failed to open SSO login:", error);
			return { success: false, error: String(error) };
		}
	}

	/**
	 * Handle SSO callback from local server. Empty or whitespace-only keys are
	 * ignored so a malformed redirect cannot complete a pending login.
	 */
	handleSsoCallbackFromServer(apiKey: string): void {
		const normalized = apiKey?.trim();
		if (!normalized) {
			logger.warn("Ignoring SSO callback without a valid API key");
			return;
		}

		logger.info("Received callback from server with API key");
		if (this.pendingCallback) {
			this.pendingCallback(normalized);
		} else {
			logger.warn("No pending callback to handle API key");
		}
	}

	/**
	 * Wait for SSO callback with timeout. Starting a new wait supersedes any
	 * previous wait so no promise is left unresolved.
	 */
	async waitForSsoCallback(
		_event: IpcMainInvokeEvent,
		timeoutMs: number = 300000,
	): Promise<{ success: boolean; apiKey?: string; error?: string }> {
		logger.debug("Waiting for callback, timeout:", timeoutMs);
		this.resolvePending({ success: false, error: "SSO login superseded by a new request" });
		this.clearTimer();

		return new Promise((resolve) => {
			this.pendingResolve = resolve;

			this.callbackTimeout = setTimeout(() => {
				logger.debug("Callback timeout");
				this.pendingCallback = null;
				this.pendingResolve = null;
				this.callbackTimeout = null;
				resolve({ success: false, error: "SSO login timed out" });
			}, timeoutMs);

			// Set callback handler
			this.pendingCallback = (apiKey: string) => {
				logger.debug("Callback handler called with API key");
				this.clearTimer();
				this.pendingCallback = null;
				this.pendingResolve = null;
				resolve({ success: true, apiKey });
			};
		});
	}

	/**
	 * Cancel pending SSO login and resolve the waiter with a cancellation error.
	 */
	cancelSsoLogin(_event: IpcMainInvokeEvent): void {
		logger.info("Canceling SSO login");
		this.clearTimer();
		this.pendingCallback = null;
		this.resolvePending({ success: false, error: "SSO login cancelled" });
	}

	private clearTimer(): void {
		if (this.callbackTimeout) {
			clearTimeout(this.callbackTimeout);
			this.callbackTimeout = null;
		}
	}

	private resolvePending(result: SsoCallbackResult): void {
		const resolve = this.pendingResolve;
		this.pendingResolve = null;
		this.pendingCallback = null;
		resolve?.(result);
	}
}

export const ssoService = new SsoService();
