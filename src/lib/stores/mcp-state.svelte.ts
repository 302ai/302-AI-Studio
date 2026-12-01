import { PersistedState } from "$lib/hooks/persisted-state.svelte";
import type { McpServer } from "@shared/storage/mcp";

const persistedMcpState = new PersistedState<McpServer[]>("app-mcp-servers", []);

$effect.root(() => {
	$effect(() => {
		// eslint-disable-next-line @typescript-eslint/no-unused-expressions
		persistedMcpState.current;
	});
});

class McpState {
	servers = $derived(persistedMcpState.current);
	isHydrated = $derived(persistedMcpState.isHydrated);
	enabledServers = $derived(this.servers.filter((s) => s.enabled));

	getServer(id: string): McpServer | null {
		return this.servers.find((s) => s.id === id) || null;
	}

	addServer(server: McpServer) {
		persistedMcpState.current = [...persistedMcpState.current, server];
	}

	updateServer(id: string, updates: Partial<McpServer>) {
		persistedMcpState.current = persistedMcpState.current.map((s) =>
			s.id === id ? { ...s, ...updates, updatedAt: new Date() } : s,
		);
	}

	removeServer(id: string) {
		persistedMcpState.current = persistedMcpState.current.filter((s) => s.id !== id);
	}

	toggleEnabled(id: string): boolean {
		const server = this.getServer(id);
		if (!server) return false;

		this.updateServer(id, { enabled: !server.enabled });
		return true;
	}

	reorderServers(newOrder: McpServer[]) {
		persistedMcpState.current = [...newOrder];
	}

	getSortedServers(): McpServer[] {
		return [...this.servers].sort((a, b) => a.order - b.order);
	}

	getServerUrlsByIds(ids: string[]): string[] {
		return this.servers
			.filter((server) => ids.includes(server.id))
			.map((server) => server.url)
			.filter((url) => url !== null);
	}

	getMCPInfosByIds(ids: string[]): { url: string; name: string }[] {
		return this.servers
			.filter((server) => server.id && ids.includes(server.id))
			.map((server) => ({ url: server.url, name: server.name }))
			.filter((info): info is { url: string; name: string } => info.url !== null);
	}
	/**
	 * Filter server IDs to only include streamableHTTP type servers
	 * @param ids - Array of server IDs to filter
	 * @returns Object with compatible IDs and filtered out server names
	 */
	filterStreamableHTTPServers(ids: string[]): {
		compatibleIds: string[];
		filteredNames: string[];
	} {
		const compatibleIds: string[] = [];
		const filteredNames: string[] = [];

		for (const id of ids) {
			const server = this.getServer(id);
			if (server) {
				if (server.type === "streamableHTTP") {
					compatibleIds.push(id);
				} else {
					filteredNames.push(server.name);
				}
			}
		}

		return { compatibleIds, filteredNames };
	}
}

export const mcpState = new McpState();
