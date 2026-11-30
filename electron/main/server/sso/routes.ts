import { createLogger } from "@shared/logger";
import { Hono, type Context } from "hono";
import { ssoService } from "../../services/sso-service";
import { normalizeSsoQuery } from "../validation";

const logger = createLogger("server");

const I18N = {
	zh: {
		successTitle: "登录成功",
		successMessage: "您可以关闭此页面，返回应用继续使用",
		errorTitle: "登录失败",
		errorMessage: "未收到有效的 API Key",
	},
	en: {
		successTitle: "Login Successful",
		successMessage: "You can close this page and return to the app",
		errorTitle: "Login Failed",
		errorMessage: "No valid API Key received",
	},
};

function renderPage(options: {
	title: string;
	message: string;
	icon: string;
	iconColor?: string;
	background: string;
	closeOnLoad?: boolean;
}): string {
	const { title, message, icon, iconColor, background, closeOnLoad } = options;

	return `
		<!DOCTYPE html>
		<html>
		<head>
			<title>${title}</title>
			<meta charset="utf-8">
			<style>
				body {
					font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
					display: flex;
					align-items: center;
					justify-content: center;
					height: 100vh;
					margin: 0;
					background: ${background};
				}
				.container {
					text-align: center;
					background: white;
					padding: 40px;
					border-radius: 20px;
					box-shadow: 0 10px 40px rgba(0,0,0,0.2);
				}
				.icon {
					font-size: 64px;
					margin-bottom: 20px;
					${iconColor ? `color: ${iconColor};` : ""}
				}
				h1 {
					color: #333;
					margin: 0 0 10px 0;
				}
				p {
					color: #666;
					margin: 0;
				}
			</style>
		</head>
		<body>
			<div class="container">
				<div class="icon">${icon}</div>
				<h1>${title}</h1>
				<p>${message}</p>
			</div>
			${closeOnLoad ? "<script>setTimeout(() => window.close(), 2000);</script>" : ""}
		</body>
		</html>
	`;
}

/** Render the SSO result page and forward a valid key to the SSO service. */
export function renderSsoCallbackPage(
	c: Context,
	apikey: string | undefined,
	lang: string,
): Response | Promise<Response> {
	const t = I18N[lang as "zh" | "en"] || I18N.zh;

	if (apikey) {
		try {
			ssoService.handleSsoCallbackFromServer(apikey);
		} catch (error) {
			logger.error("[SSO Callback] Failed to hand the API key to the SSO service:", error);
		}

		return c.html(
			renderPage({
				title: t.successTitle,
				message: t.successMessage,
				icon: "✓",
				background: "linear-gradient(135deg, #667eea 0%, #764ba2 100%)",
				closeOnLoad: true,
			}),
		);
	}

	return c.html(
		renderPage({
			title: t.errorTitle,
			message: t.errorMessage,
			icon: "✗",
			iconColor: "#f56c6c",
			background: "#f5f5f5",
		}),
	);
}

/**
 * Split a language parameter that may contain a malformed embedded API key.
 *
 * Historical redirect URLs can look like `?lang=zh?apikey=xxx` (a second `?`
 * instead of `&`), so the query value contains both pieces.
 */
export function extractLangAndApiKey(
	langParam: string | undefined,
	apikeyParam: string | undefined,
): { lang: string; apikey: string | undefined } {
	let lang = langParam || "zh";
	let apikey = apikeyParam;

	if (!apikey && lang.includes("?apikey=")) {
		const match = lang.match(/\?apikey=([^&]+)/);
		if (match?.[1]) {
			try {
				apikey = decodeURIComponent(match[1]);
			} catch {
				apikey = match[1];
			}
			lang = lang.split("?")[0] || "zh";
		}
	}

	apikey = apikey?.trim() || undefined;
	if (apikey && apikey.length > 4096) {
		apikey = undefined;
	}

	return { lang, apikey };
}

export function registerSsoRoutes(app: Hono): void {
	// Language is in the path because 302.AI appends ?apikey= to the redirect URL.
	app.get("/sso/callback/:lang", async (c) => {
		const query = normalizeSsoQuery(c.req.query());
		const { lang, apikey } = extractLangAndApiKey(
			c.req.param("lang") ?? query.lang,
			query.apikey,
		);
		const uid = query.uid;
		const username = query.username;

		logger.debug("[SSO Callback] Received:", {
			apikey: apikey ? "exists" : "missing",
			uid,
			username,
			lang,
		});

		return renderSsoCallbackPage(c, apikey, lang);
	});

	// Backwards compatibility for the old query-parameter format.
	app.get("/sso/callback", async (c) => {
		const query = normalizeSsoQuery(c.req.query());
		const { lang, apikey } = extractLangAndApiKey(query.lang, query.apikey);
		const uid = query.uid;
		const username = query.username;

		logger.debug("[SSO Callback Legacy] Received:", {
			apikey: apikey ? "exists" : "missing",
			uid,
			username,
			lang,
		});

		return renderSsoCallbackPage(c, apikey, lang);
	});
}
