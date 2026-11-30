import { SvelteMap } from "svelte/reactivity";
import { createLogger } from "@shared/logger";

const logger = createLogger("state");

interface ThreadBusyEntry {
	isBusy: boolean;
	reason?: string;
}

export interface ThreadBusyStateDeps {
	getBusyThreads: () => Promise<Record<string, ThreadBusyEntry> | null>;
	onThreadBusyStateChanged: (
		callback: (event: { threadId: string; isBusy: boolean; reason?: string }) => void,
	) => (() => void) | void;
}

const createDefaultDeps = (): ThreadBusyStateDeps => ({
	getBusyThreads: () => window.electronAPI.threadStateService.getBusyThreads(),
	onThreadBusyStateChanged: (callback) => window.electronAPI.onThreadBusyStateChanged(callback),
});

export class ThreadBusyState {
	private busyMap = new SvelteMap<string, ThreadBusyEntry>();
	private readonly deps: ThreadBusyStateDeps;
	private unsubscribe: (() => void) | null = null;
	private disposed = false;

	constructor(deps: ThreadBusyStateDeps = createDefaultDeps()) {
		this.deps = deps;
		this.init();
	}

	private async init(): Promise<void> {
		// Subscribe BEFORE the initial snapshot. Registering afterwards loses
		// any transition that happens while getBusyThreads() is in flight.
		const touched: string[] = [];
		const unsubscribe = this.deps.onThreadBusyStateChanged((event) => {
			if (this.disposed) return;
			if (!touched.includes(event.threadId)) {
				touched.push(event.threadId);
			}
			logger.info("Busy state changed:", event);
			if (event.isBusy) {
				this.busyMap.set(event.threadId, { isBusy: true, reason: event.reason });
			} else {
				this.busyMap.delete(event.threadId);
			}
		});
		if (typeof unsubscribe === "function") {
			this.unsubscribe = unsubscribe;
		}

		try {
			const initialBusyThreads = await this.deps.getBusyThreads();
			if (this.disposed) return;
			logger.info("Initial busy threads:", initialBusyThreads);
			if (!initialBusyThreads) return;

			// The snapshot predates any event we observed during the await;
			// never let it resurrect a thread that became idle meanwhile.
			for (const [threadId, state] of Object.entries(initialBusyThreads)) {
				if (touched.includes(threadId)) continue;
				if (!state || typeof state.isBusy !== "boolean") continue;
				this.busyMap.set(threadId, { isBusy: state.isBusy, reason: state.reason });
			}
		} catch (error) {
			logger.error("Failed to get initial busy threads:", error);
		}
	}

	/**
	 * Check if a thread is busy (streaming or generating title)
	 */
	isBusy(threadId: string | undefined): boolean {
		if (!threadId) return false;
		return this.busyMap.has(threadId);
	}

	/**
	 * Get the reason why a thread is busy
	 */
	getReason(threadId: string | undefined): string | undefined {
		if (!threadId) return undefined;
		return this.busyMap.get(threadId)?.reason;
	}

	dispose(): void {
		this.disposed = true;
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.busyMap.clear();
	}
}

export const threadBusyState = new ThreadBusyState();
