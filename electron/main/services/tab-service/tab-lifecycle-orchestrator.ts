import { createLogger } from "@shared/logger";

import {
	TabLifecycleMachine,
	defaultTabLifecycleScheduler,
	type RegisterTabOptions,
	type TabLifecycleRecord,
	type TabLifecycleScheduler,
	type TabLifecycleState,
} from "./tab-lifecycle";

const logger = createLogger("services");

export const DEFAULT_PENDING_DESTROY_DELAY_MS = 5000;

export type CloseTabOutcome = "pending-destroy" | "destroying" | "already-destroyed" | "unknown";

/**
 * Runtime side effects required by the lifecycle orchestrator. The Electron
 * implementation lives in `TabService`; tests provide a small fake.
 *
 * Everything that touches BrowserWindow / WebContentsView / storage is behind
 * this interface, which keeps the orchestration deterministic and offline.
 */
export interface TabLifecyclePorts {
	getTabWindowId(tabId: string): number | undefined;
	isThreadBusy(tabId: string): boolean;
	isViewAlive(tabId: string): boolean;
	/** Remove the view from its window (without destroying it). */
	detachView(tabId: string): void;
	/** Close/destroy the WebContents for a tab view. */
	closeView(tabId: string, waitForBeforeUnload: boolean): void;
	/** Cleanup for tabs that have no live view (sleeping / already gone). */
	cleanupWithoutView(tabId: string, windowId: number): Promise<void>;
	/** Full cleanup after a webContents `destroyed` event. */
	cleanupAfterDestroy(tabId: string, windowId: number): Promise<void>;
	/** A sleeping tab's webContents was destroyed (keep tab metadata). */
	onSleepingViewDestroyed(tabId: string): void;
	/** Re-attach + rewire an existing view into another window. */
	migrateView(tabId: string, toWindowId: number): Promise<void>;
	/** Persist the resurrected tab as the active tab of the target window. */
	persistResurrectedTab(
		tabId: string,
		threadId: string | undefined,
		toWindowId: number,
	): Promise<void>;
	/** Focus/activate the tab after resurrection. */
	focusTab(tabId: string, windowId: number): Promise<void>;
}

export interface TabLifecycleOrchestratorOptions {
	machine?: TabLifecycleMachine;
	scheduler?: TabLifecycleScheduler;
	pendingDestroyDelayMs?: number;
}

/**
 * Coordinates the lifecycle state machine with runtime side effects.
 *
 * Race-sensitive operations live here rather than in the Electron service:
 * - duplicate closes are idempotent (`beginDestroy` returns false);
 * - pending destroys are generation-guarded and cancelable by resurrection;
 * - a view that is destroyed while its tab is sleeping keeps metadata;
 * - force-destroy failures still release metadata mappings.
 */
export class TabLifecycleOrchestrator {
	private readonly machine: TabLifecycleMachine;
	private readonly ports: TabLifecyclePorts;
	private readonly pendingDestroyDelayMs: number;

	constructor(ports: TabLifecyclePorts, options: TabLifecycleOrchestratorOptions = {}) {
		this.ports = ports;
		this.pendingDestroyDelayMs =
			options.pendingDestroyDelayMs ?? DEFAULT_PENDING_DESTROY_DELAY_MS;
		this.machine =
			options.machine ??
			new TabLifecycleMachine(options.scheduler ?? defaultTabLifecycleScheduler);
	}

	register(tabId: string, options: RegisterTabOptions): boolean {
		return this.machine.register(tabId, options);
	}

	get(tabId: string): TabLifecycleRecord | undefined {
		return this.machine.get(tabId);
	}

	getState(tabId: string): TabLifecycleState | undefined {
		return this.machine.getState(tabId);
	}

	isSleeping(tabId: string): boolean {
		return this.machine.isSleeping(tabId);
	}

	isPendingDestroy(tabId: string): boolean {
		return this.machine.isPendingDestroy(tabId);
	}

	findPendingByThread(threadId: string): TabLifecycleRecord[] {
		return this.machine.findPendingByThread(threadId);
	}

	activate(tabId: string, windowId: number): boolean {
		// Re-activating a tab that is waiting for delayed destruction is an
		// explicit revival: cancel the timer before restoring the active state.
		if (this.machine.isPendingDestroy(tabId)) {
			logger.info(`[TabLifecycle] Activation revived pending tab ${tabId}`);
			this.machine.cancelPendingDestroy(tabId);
		}
		return this.machine.activate(windowId, tabId);
	}

	markSleeping(tabId: string): boolean {
		return this.machine.sleep(tabId);
	}

	markAwake(tabId: string, windowId?: number): boolean {
		return this.machine.wake(tabId, windowId);
	}

	/** Mark a tab destroyed without scheduling delayed destruction. */
	beginDestroy(tabId: string): boolean {
		return this.machine.beginDestroy(tabId);
	}

	/** Remove a tab record after its cleanup completed. */
	completeDestroy(tabId: string): TabLifecycleRecord | undefined {
		return this.machine.completeDestroy(tabId);
	}

	/**
	 * Close a tab. Busy tabs are detached immediately and destroyed later; the
	 * caller can resurrect them while they are pending.
	 */
	async closeTab(tabId: string): Promise<CloseTabOutcome> {
		const record = this.machine.get(tabId);
		if (!record) return "unknown";

		if (record.state === "destroyed") return "already-destroyed";
		if (record.state === "pending-destroy") return "pending-destroy";

		if (this.ports.isThreadBusy(tabId)) {
			logger.info(`[TabLifecycle] Tab ${tabId} is busy, deferring destruction`);
			this.safeDetach(tabId);
			this.machine.schedulePendingDestroy(
				tabId,
				() => {
					void this.forceDestroy(tabId);
				},
				this.pendingDestroyDelayMs,
			);
			return "pending-destroy";
		}

		if (!this.machine.beginDestroy(tabId)) {
			return "already-destroyed";
		}

		if (this.ports.isViewAlive(tabId)) {
			this.safeDetach(tabId);
			try {
				this.ports.closeView(tabId, true);
			} catch (error) {
				logger.error(`[TabLifecycle] Failed to close view for tab ${tabId}:`, error);
				await this.cleanupOrphanRecord(tabId, record.windowId);
			}
		} else {
			await this.cleanupOrphanRecord(tabId, record.windowId);
		}

		return "destroying";
	}

	/**
	 * A thread became idle. Re-arm every pending destroy for that thread with
	 * the grace period, replacing any previous timer.
	 */
	notifyThreadIdle(threadId: string): number {
		const pending = this.machine.findPendingByThread(threadId);
		for (const record of pending) {
			this.machine.reschedulePendingDestroy(
				record.tabId,
				() => {
					void this.forceDestroy(record.tabId);
				},
				this.pendingDestroyDelayMs,
			);
			logger.info(
				`[TabLifecycle] Re-armed pending destruction for tab ${record.tabId} (thread ${threadId})`,
			);
		}
		return pending.length;
	}

	/**
	 * Execute a pending destruction. The state machine has already moved the
	 * tab to `destroyed` when the timer fires.
	 */
	async forceDestroy(tabId: string): Promise<boolean> {
		const record = this.machine.get(tabId);
		if (!record || record.state !== "destroyed") {
			logger.info(
				`[TabLifecycle] Tab ${tabId} is no longer pending destruction (resurrected?), skipping`,
			);
			return false;
		}

		// The thread can become busy again during the grace period; in that case
		// defer destruction instead of killing an active generation.
		if (this.ports.isThreadBusy(tabId)) {
			logger.info(
				`[TabLifecycle] Tab ${tabId} became busy again, re-arming pending destruction`,
			);
			this.machine.reopenPendingDestroy(
				tabId,
				() => {
					void this.forceDestroy(tabId);
				},
				this.pendingDestroyDelayMs,
			);
			return false;
		}

		try {
			if (this.ports.isViewAlive(tabId)) {
				this.safeDetach(tabId);
				this.ports.closeView(tabId, false);
				logger.info(`[TabLifecycle] Force destroyed tab ${tabId}`);
			} else {
				await this.cleanupOrphanRecord(tabId, record.windowId);
			}
			return true;
		} catch (error) {
			logger.error(`[TabLifecycle] Force destroy failed for tab ${tabId}:`, error);
			await this.cleanupOrphanRecord(tabId, record.windowId);
			return false;
		}
	}

	/**
	 * Try to rescue a pending tab for a thread and move it into `targetWindowId`.
	 * Returns null when no valid pending tab exists.
	 */
	async resurrect(threadId: string, targetWindowId: number): Promise<TabLifecycleRecord | null> {
		const pending = this.machine.findPendingByThread(threadId);
		if (pending.length === 0) return null;

		const candidate = pending[0];
		const tabId = candidate.tabId;

		if (!this.ports.isViewAlive(tabId)) {
			logger.info(
				`[TabLifecycle] Pending tab ${tabId} has no live view, dropping it instead of resurrecting`,
			);
			this.machine.completeDestroy(tabId);
			await this.cleanupOrphanRecord(tabId, candidate.windowId);
			return null;
		}

		const restoredState = this.machine.cancelPendingDestroy(tabId);
		if (!restoredState) return null;

		logger.info(
			`[TabLifecycle] Resurrecting tab ${tabId} (${restoredState}) into window ${targetWindowId}`,
		);

		this.machine.migrate(tabId, targetWindowId);
		this.machine.activate(targetWindowId, tabId);

		try {
			await this.ports.migrateView(tabId, targetWindowId);
			await this.ports.persistResurrectedTab(tabId, candidate.threadId, targetWindowId);
			await this.ports.focusTab(tabId, targetWindowId);
		} catch (error) {
			logger.error(
				`[TabLifecycle] Resurrection side effects failed for tab ${tabId}:`,
				error,
			);
		}

		return this.machine.get(tabId) ?? null;
	}

	/** Move a tab between windows (drag / focus flows). */
	async transfer(tabId: string, toWindowId: number): Promise<boolean> {
		if (!this.machine.migrate(tabId, toWindowId)) return false;
		await this.ports.migrateView(tabId, toWindowId);
		return true;
	}

	/**
	 * Hook for the webContents `destroyed` event. Sleeping tabs keep their
	 * metadata; every other tab is finalized exactly once.
	 */
	async handleViewDestroyed(tabId: string): Promise<boolean> {
		const record = this.machine.get(tabId);
		if (!record) return false;

		if (record.state === "sleeping") {
			this.ports.onSleepingViewDestroyed(tabId);
			return false;
		}

		this.machine.completeDestroy(tabId);
		await this.ports.cleanupAfterDestroy(tabId, record.windowId);
		return true;
	}

	reset(): void {
		this.machine.reset();
	}

	private safeDetach(tabId: string): void {
		try {
			this.ports.detachView(tabId);
		} catch (error) {
			logger.error(`[TabLifecycle] Failed to detach view for tab ${tabId}:`, error);
		}
	}

	private async cleanupOrphanRecord(tabId: string, windowId: number): Promise<void> {
		try {
			await this.ports.cleanupWithoutView(tabId, windowId);
		} catch (error) {
			logger.error(`[TabLifecycle] Cleanup failed for tab ${tabId}:`, error);
		} finally {
			this.machine.completeDestroy(tabId);
		}
	}
}
