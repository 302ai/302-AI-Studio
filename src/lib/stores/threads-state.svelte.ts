import { PersistedState } from "$lib/hooks/persisted-state.svelte";
import { createLogger } from "@shared/logger";

const logger = createLogger("state");
import type { ThreadData, ThreadMetadata } from "@shared/types";
import { debounce } from "es-toolkit";
import { SvelteMap } from "svelte/reactivity";

export const persistedThreadState = new PersistedState<ThreadMetadata>(
	"ThreadStorage:thread-metadata",
	{
		threadIds: [],
		favorites: [],
	} as ThreadMetadata,
);

export interface ThreadsStateDeps {
	getThreads: () => Promise<ThreadData[] | null>;
	addFavorite: (threadId: string) => Promise<unknown>;
	removeFavorite: (threadId: string) => Promise<unknown>;
	renameThread: (threadId: string, newName: string) => Promise<unknown>;
	deleteThread: (threadId: string) => Promise<boolean>;
	broadcastExcludeSource: (event: string, data: unknown) => Promise<unknown>;
	broadcastToAll: (event: string, data: unknown) => Promise<unknown>;
	onThreadListUpdate: (callback: () => void) => (() => void) | void;
	initialThreadId: string;
}

const createDefaultDeps = (): ThreadsStateDeps => {
	const { threadService, broadcastService, onThreadListUpdate } = window.electronAPI;
	return {
		getThreads: () => threadService.getThreads(),
		addFavorite: (threadId) => threadService.addFavorite(threadId),
		removeFavorite: (threadId) => threadService.removeFavorite(threadId),
		renameThread: (threadId, newName) => threadService.renameThread(threadId, newName),
		deleteThread: (threadId) => threadService.deleteThread(threadId),
		broadcastExcludeSource: (event, data) =>
			broadcastService.broadcastExcludeSource(
				event as Parameters<typeof broadcastService.broadcastExcludeSource>[0],
				data,
			),
		broadcastToAll: (event, data) =>
			broadcastService.broadcastToAll(
				event as Parameters<typeof broadcastService.broadcastToAll>[0],
				data,
			),
		onThreadListUpdate: (callback) => onThreadListUpdate(callback),
		initialThreadId: window.thread.id,
	};
};

export class ThreadsState {
	threads = $state<ThreadData[]>([]);
	activeThreadId: string;

	private readonly deps: ThreadsStateDeps;
	private loadGeneration = 0;
	private unsubscribe: (() => void) | null = null;
	private favoritePersisters = new SvelteMap<string, ReturnType<typeof debounce>>();

	constructor(deps: ThreadsStateDeps = createDefaultDeps()) {
		this.deps = deps;
		this.activeThreadId = deps.initialThreadId;

		this.#loadThreads();

		const unsubscribe = deps.onThreadListUpdate(() => {
			logger.info("Threads updated from broadcast, re-syncing");
			void this.#loadThreads();
		});
		if (typeof unsubscribe === "function") {
			this.unsubscribe = unsubscribe;
		}
	}

	/** Public for tests/imperative refresh. */
	async refresh(): Promise<void> {
		await this.#loadThreads();
	}

	async #loadThreads(): Promise<void> {
		const generation = ++this.loadGeneration;
		const currentThreads = this.threads;
		try {
			const threadsData = await this.deps.getThreads();
			// Out-of-order responses must not overwrite a newer sync.
			if (generation !== this.loadGeneration) return;
			this.threads = threadsData ?? currentThreads;
		} catch (error) {
			if (generation !== this.loadGeneration) return;
			logger.error("Failed to load threads:", error);
			this.threads = currentThreads;
		}
	}

	toggleFavorite(threadId: string): void {
		const threadData = this.threads.find((t) => t.threadId === threadId);
		if (!threadData) return;

		const nextFavorite = !threadData.isFavorite;
		// Update immediately for responsive UI; only the IPC/broadcast work is
		// debounced so rapid double-clicks collapse into one backend call.
		threadData.isFavorite = nextFavorite;
		this.#getFavoritePersister(threadId)(threadId, nextFavorite);
	}

	/**
	 * Debounce per thread. A single debounced function would drop a favorite
	 * toggle for thread A when the user toggles thread B within the window.
	 */
	#getFavoritePersister(threadId: string): ReturnType<typeof debounce> {
		const existing = this.favoritePersisters.get(threadId);
		if (existing) return existing;

		const persister = debounce(async (id: string, shouldFavorite: boolean) => {
			try {
				if (shouldFavorite) {
					await this.deps.addFavorite(id);
				} else {
					await this.deps.removeFavorite(id);
				}
				await this.deps.broadcastExcludeSource("thread-list-updated", {});
			} catch (error) {
				const threadData = this.threads.find((t) => t.threadId === id);
				if (threadData) {
					threadData.isFavorite = !shouldFavorite;
				}
				logger.error("Failed to toggle favorite:", error);
			}
		}, 100);

		this.favoritePersisters.set(threadId, persister);
		return persister;
	}

	async renameThread(threadId: string, newName: string): Promise<void> {
		try {
			await this.deps.renameThread(threadId, newName);
			await this.deps.broadcastToAll("thread-list-updated", { threadId });
		} catch (error) {
			logger.error("Failed to rename thread:", error);
		}
	}

	async deleteThread(threadId: string): Promise<boolean> {
		try {
			const success = await this.deps.deleteThread(threadId);
			if (success) {
				if (this.activeThreadId === threadId) {
					this.activeThreadId = "";
				}
				// 主动从本地状态中移除该 thread，确保 UI 立即更新
				this.threads = this.threads.filter((t) => t.threadId !== threadId);
				// 广播给其他窗口，让它们也刷新线程列表
				await this.deps.broadcastExcludeSource("thread-list-updated", {});
			}
			return success;
		} catch (error) {
			logger.error("Failed to delete thread:", error);
			return false;
		}
	}

	dispose(): void {
		this.unsubscribe?.();
		this.unsubscribe = null;
		for (const persister of this.favoritePersisters.values()) {
			persister.cancel();
		}
		this.favoritePersisters.clear();
	}
}

export const threadsState = new ThreadsState();
