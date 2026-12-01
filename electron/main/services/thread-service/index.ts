import { createLogger } from "@shared/logger";
import type { ThreadData } from "@shared/types";
import type { IpcMainInvokeEvent } from "electron";
import { broadcastService } from "../broadcast-service";
import { threadStorage } from "../storage-service/thread-storage";

const logger = createLogger("services");

export class ThreadService {
	async addThread(_event: IpcMainInvokeEvent, threadId: string): Promise<boolean> {
		try {
			await threadStorage.addThread(threadId);
			return true;
		} catch (error) {
			logger.error("ThreadService: Failed to add thread:", error);
			return false;
		}
	}

	async getThreads(_event: IpcMainInvokeEvent): Promise<ThreadData[] | null> {
		try {
			return await threadStorage.getThreadsData();
		} catch (error) {
			logger.error("ThreadService: Failed to get threads:", error);
			return null;
		}
	}

	async getThread(_event: IpcMainInvokeEvent, threadId: string): Promise<ThreadData | null> {
		try {
			return await threadStorage.getThread(threadId);
		} catch (error) {
			logger.error("ThreadService: Failed to get thread:", error);
			return null;
		}
	}

	async deleteThread(_event: IpcMainInvokeEvent, threadId: string): Promise<boolean> {
		try {
			await threadStorage.deleteThread(threadId);
			broadcastService.broadcastChannelToAll("broadcast-event", {
				broadcastEvent: "thread-list-updated",
				data: {},
			});
			return true;
		} catch (error) {
			logger.error("ThreadService: Failed to delete thread:", error);
			return false;
		}
	}

	async renameThread(
		_event: IpcMainInvokeEvent,
		threadId: string,
		newName: string,
	): Promise<boolean> {
		try {
			await threadStorage.renameThread(threadId, newName);
			return true;
		} catch (error) {
			logger.error("ThreadService: Failed to rename thread:", error);
			return false;
		}
	}

	async addFavorite(_event: IpcMainInvokeEvent, threadId: string): Promise<boolean> {
		try {
			await threadStorage.addFavorite(threadId);
			return true;
		} catch (error) {
			logger.error("ThreadService: Failed to add favorite:", error);
			return false;
		}
	}

	async removeFavorite(_event: IpcMainInvokeEvent, threadId: string): Promise<boolean> {
		try {
			await threadStorage.removeFavorite(threadId);
			return true;
		} catch (error) {
			logger.error("ThreadService: Failed to remove favorite:", error);
			return false;
		}
	}

	/**
	 * Clear selectedModel references from all threads for deleted models
	 * Used when models are deleted to prevent stale references
	 * @param deletedModelIds - Array of model IDs that were deleted
	 * @returns Number of threads that had their selectedModel cleared
	 */
	async clearDeletedModelReferences(
		_event: IpcMainInvokeEvent,
		deletedModelIds: string[],
	): Promise<number> {
		try {
			const deletedModelIdsSet = new Set(deletedModelIds);
			const clearedCount =
				await threadStorage.clearDeletedModelReferences(deletedModelIdsSet);

			if (clearedCount > 0) {
				// Broadcast thread list update to refresh UI
				broadcastService.broadcastChannelToAll("broadcast-event", {
					broadcastEvent: "thread-list-updated",
					data: {},
				});
			}

			return clearedCount;
		} catch (error) {
			logger.error("ThreadService: Failed to clear deleted model references:", error);
			return 0;
		}
	}
}

export const threadService = new ThreadService();
