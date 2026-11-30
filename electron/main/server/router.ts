import { serve } from "@hono/node-server";
import { createLogger } from "@shared/logger";
import getPort from "get-port";
import { Hono } from "hono";
import { registerAuxiliaryRoutes } from "./auxiliary/routes";
import { registerChatRoutes } from "./chat/routes";
import { registerSsoRoutes } from "./sso/routes";

const logger = createLogger("server");

export type { RouterRequestBody } from "./types";

/**
 * Build the local server application.
 *
 * Routes are grouped by responsibility (chat, auxiliary generation, SSO) and
 * assembled here. Tests can call this factory without starting a listener.
 */
export function createApp(): Hono {
	const app = new Hono();
	registerChatRoutes(app);
	registerAuxiliaryRoutes(app);
	registerSsoRoutes(app);
	return app;
}

/** Shared application instance used by the main process listener. */
export const app = createApp();

export async function initServer(preferredPort = 8089): Promise<number> {
	const port = await getPort({ port: preferredPort });

	serve({
		fetch: app.fetch,
		port,
		hostname: "localhost",
	});

	logger.debug(`Server started successfully on port ${port}`);
	return port;
}
