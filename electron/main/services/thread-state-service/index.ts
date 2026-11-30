import type { IpcMainInvokeEvent } from "electron";
import { broadcastService, emitter } from "../broadcast-service";
import { codeAgentStorage } from "../storage-service/code-agent/code-agent-storage";
import { ThreadBusyRegistry } from "./thread-busy-registry";

export class ThreadStateService {
	private readonly busyThreads = new ThreadBusyRegistry();

	/**
	 * Update thread busy state and broadcast to all
	 */
	async updateBusyState(
		_event: IpcMainInvokeEvent,
		data: { threadId: string; isBusy: boolean; reason?: string },
	): Promise<void> {
		const { threadId, isBusy, reason } = data;
		if (!threadId) return;

		const changed = isBusy
			? this.busyThreads.set(threadId, { isBusy: true, reason })
			: this.busyThreads.clear(threadId);

		// Duplicate state reports are common (streaming lifecycle + title
		// generation). Do not spam renderers or re-arm pending tab cleanup
		// with no actual transition.
		if (!changed) return;

		// Emit internal event for other main process services (e.g. TabService)
		emitter.emit("thread-busy-state-changed", data);

		// Trigger broadcast through broadcastService
		await broadcastService.broadcastToAll(_event, "thread-busy-state-changed", data);
	}

	/**
	 * Get current busy threads
	 */
	async getBusyThreads(
		_event: IpcMainInvokeEvent,
	): Promise<Record<string, { isBusy: boolean; reason?: string }>> {
		return this.busyThreads.snapshot();
	}

	/**
	 * Get all busy threads where code-agent config type is 'local'
	 */
	async getBusyLocalAgentThreads(_event: IpcMainInvokeEvent): Promise<string[]> {
		const threadIds = this.busyThreads.getBusyThreadIds();
		const configs = await Promise.allSettled(
			threadIds.map(async (threadId) => ({
				threadId,
				...(await codeAgentStorage.getCodeAgentConfig(threadId)),
			})),
		);
		return configs.flatMap((result) => {
			if (
				result.status === "fulfilled" &&
				result.value.isOK &&
				result.value.data.type === "local"
			) {
				return [result.value.threadId];
			}
			return [];
		});
	}

	isThreadBusy(threadId: string): boolean {
		return this.busyThreads.isBusy(threadId);
	}

	/** Reset state (used on quit and by tests). */
	clearAll(): void {
		this.busyThreads.clearAll();
	}
}

export const threadStateService = new ThreadStateService();
