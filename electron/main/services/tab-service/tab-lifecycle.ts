/**
 * Pure tab lifecycle state machine.
 *
 * This module deliberately has no Electron / GUI / session dependencies. All
 * runtime side effects (timers, view creation, storage writes) are injected by
 * the caller so the lifecycle rules can be exercised in isolation with plain
 * fake timers.
 *
 * State graph:
 *
 *   background ──activate──▶ active ──deactivate──▶ background
 *       │                      │
 *       ├────────sleep─────────┴────────────▶ sleeping
 *       │                                      │
 *       └──────pending-destroy◀───wake─────────┘
 *                    │
 *                    └──destroy──▶ destroyed ──complete──▶ (removed)
 *
 * `pending-destroy` is entered from any live state. `cancelPendingDestroy`
 * restores the state that was active before the destroy request, which is what
 * makes resurrection safe. Timers carry a generation token so a stale callback
 * that is already queued cannot destroy a resurrected tab.
 */

export type TabLifecycleState =
	| "active"
	| "background"
	| "sleeping"
	| "pending-destroy"
	| "destroyed";

export type RestorableTabLifecycleState = Exclude<
	TabLifecycleState,
	"pending-destroy" | "destroyed"
>;

export interface TabLifecycleRecord {
	tabId: string;
	windowId: number;
	threadId?: string;
	state: TabLifecycleState;
	previousState: RestorableTabLifecycleState;
}

export interface RegisterTabOptions {
	windowId: number;
	threadId?: string;
	isSleeping?: boolean;
	/**
	 * When false, a destroyed record is treated as terminal and registration is
	 * rejected. Wake paths use this to detect that the tab was closed while the
	 * new view was being created.
	 */
	reviveDestroyed?: boolean;
}

export interface TabLifecycleScheduler {
	setTimeout(callback: () => void, delayMs: number): unknown;
	clearTimeout(handle: unknown): void;
}

export const defaultTabLifecycleScheduler: TabLifecycleScheduler = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface PendingDestroyTimer {
	handle: unknown;
	token: number;
}

export class TabLifecycleMachine {
	private readonly records = new Map<string, TabLifecycleRecord>();
	private readonly timers = new Map<string, PendingDestroyTimer>();
	private readonly timerTokens = new Map<string, number>();
	private readonly scheduler: TabLifecycleScheduler;
	private nextToken = 0;

	constructor(scheduler: TabLifecycleScheduler = defaultTabLifecycleScheduler) {
		this.scheduler = scheduler;
	}

	/**
	 * Register (or update) a tab. Existing live records only refresh their
	 * window/thread metadata; the lifecycle state is preserved.
	 *
	 * @returns false when the record was already destroyed and
	 * `reviveDestroyed === false`.
	 */
	register(tabId: string, options: RegisterTabOptions): boolean {
		const { windowId, threadId, isSleeping = false, reviveDestroyed = true } = options;
		const existing = this.records.get(tabId);

		if (existing) {
			if (existing.state === "destroyed" && !reviveDestroyed) {
				return false;
			}

			if (existing.state === "pending-destroy") {
				// A new view for a tab that is waiting for destruction means the
				// tab was revived by another path. Cancel the pending destroy.
				this.cancelPendingDestroy(tabId);
			}

			existing.windowId = windowId;
			existing.threadId = threadId ?? existing.threadId;
			if (existing.state === "destroyed") {
				existing.state = isSleeping ? "sleeping" : "background";
				existing.previousState = existing.state;
			} else if (isSleeping && existing.state === "background") {
				existing.state = "sleeping";
			}
			return true;
		}

		const state: RestorableTabLifecycleState = isSleeping ? "sleeping" : "background";
		this.records.set(tabId, {
			tabId,
			windowId,
			threadId,
			state,
			previousState: state,
		});
		return true;
	}

	get(tabId: string): TabLifecycleRecord | undefined {
		const record = this.records.get(tabId);
		return record ? { ...record } : undefined;
	}

	getState(tabId: string): TabLifecycleState | undefined {
		return this.records.get(tabId)?.state;
	}

	isActive(tabId: string): boolean {
		return this.records.get(tabId)?.state === "active";
	}

	isSleeping(tabId: string): boolean {
		return this.records.get(tabId)?.state === "sleeping";
	}

	isPendingDestroy(tabId: string): boolean {
		return this.records.get(tabId)?.state === "pending-destroy";
	}

	isDestroyed(tabId: string): boolean {
		return this.records.get(tabId)?.state === "destroyed";
	}

	getActiveTabId(windowId: number): string | undefined {
		for (const record of this.records.values()) {
			if (record.windowId === windowId && record.state === "active") {
				return record.tabId;
			}
		}
		return undefined;
	}

	listByWindow(windowId: number): TabLifecycleRecord[] {
		return [...this.records.values()]
			.filter((record) => record.windowId === windowId)
			.map((record) => ({ ...record }));
	}

	findPendingByThread(threadId: string): TabLifecycleRecord[] {
		return [...this.records.values()]
			.filter((record) => record.threadId === threadId && record.state === "pending-destroy")
			.map((record) => ({ ...record }));
	}

	/**
	 * Mark a tab as the active tab of a window. A sleeping tab must be woken
	 * before it can be activated; this keeps "active" implying a live view.
	 */
	activate(windowId: number, tabId: string): boolean {
		const target = this.records.get(tabId);
		if (!target || target.state === "sleeping" || target.state === "pending-destroy") {
			return false;
		}
		if (target.state === "destroyed") {
			return false;
		}

		const previousActiveId = this.getActiveTabId(windowId);
		if (previousActiveId && previousActiveId !== tabId) {
			const previous = this.records.get(previousActiveId);
			if (previous && previous.state === "active") {
				previous.state = "background";
				previous.previousState = "background";
			}
		}

		// Activation can move a tab between windows (cross-window focus).
		target.windowId = windowId;
		target.state = "active";
		target.previousState = "active";
		return true;
	}

	deactivate(tabId: string): boolean {
		const record = this.records.get(tabId);
		if (!record || record.state !== "active") return false;
		record.state = "background";
		record.previousState = "background";
		return true;
	}

	/**
	 * Put a background tab to sleep. Active / busy / pending tabs cannot be
	 * slept; the caller must re-check those preconditions immediately before
	 * calling this (the view snapshot is awaited in between).
	 */
	sleep(tabId: string): boolean {
		const record = this.records.get(tabId);
		if (!record) return false;
		if (record.state !== "background") return false;
		record.state = "sleeping";
		record.previousState = "sleeping";
		return true;
	}

	wake(tabId: string, windowId?: number): boolean {
		const record = this.records.get(tabId);
		if (!record) return false;
		if (record.state !== "sleeping") return false;
		record.state = "background";
		record.previousState = "background";
		if (windowId !== undefined) {
			record.windowId = windowId;
		}
		return true;
	}

	/**
	 * Enter pending-destroy and schedule the final destruction callback. The
	 * callback only runs while the tab is still pending and its timer token
	 * matches, so resurrect / reschedule cannot be undone by a stale timer.
	 */
	schedulePendingDestroy(tabId: string, onDestroy: () => void, delayMs: number): boolean {
		const record = this.records.get(tabId);
		if (!record || record.state === "destroyed") return false;

		if (record.state !== "pending-destroy") {
			record.previousState =
				record.state === "active" || record.state === "sleeping"
					? record.state
					: "background";
			record.state = "pending-destroy";
		}

		this.clearTimer(tabId);
		const token = ++this.nextToken;
		this.timerTokens.set(tabId, token);
		const handle = this.scheduler.setTimeout(
			() => {
				if (this.timerTokens.get(tabId) !== token) return;
				if (this.timerTokens.get(tabId) === token) {
					this.timerTokens.delete(tabId);
				}
				const current = this.records.get(tabId);
				if (!current || current.state !== "pending-destroy") {
					return;
				}
				this.timers.delete(tabId);
				current.state = "destroyed";
				onDestroy();
			},
			Math.max(0, delayMs),
		);
		this.timers.set(tabId, { handle, token });
		return true;
	}

	/** Re-arm an already pending destroy (e.g. the thread became idle again). */
	reschedulePendingDestroy(tabId: string, onDestroy: () => void, delayMs: number): boolean {
		if (!this.records.get(tabId) || this.records.get(tabId)?.state !== "pending-destroy") {
			return false;
		}
		return this.schedulePendingDestroy(tabId, onDestroy, delayMs);
	}

	/**
	 * Put a timed-out destroy back into pending state. Used when the thread
	 * became busy again during the grace period.
	 */
	reopenPendingDestroy(tabId: string, onDestroy: () => void, delayMs: number): boolean {
		const record = this.records.get(tabId);
		if (!record || record.state !== "destroyed") return false;
		record.state = "pending-destroy";
		return this.schedulePendingDestroy(tabId, onDestroy, delayMs);
	}

	/**
	 * Cancel a pending destroy (resurrection). Restores the state the tab had
	 * before the destroy was requested.
	 */
	cancelPendingDestroy(tabId: string): RestorableTabLifecycleState | undefined {
		const record = this.records.get(tabId);
		if (!record || record.state !== "pending-destroy") return undefined;

		this.clearTimer(tabId);
		record.state = record.previousState;
		return record.state;
	}

	/**
	 * Mark a tab as destroyed. Idempotent: repeated closes only run the side
	 * effects once.
	 */
	beginDestroy(tabId: string): boolean {
		const record = this.records.get(tabId);
		if (!record || record.state === "destroyed") return false;
		this.clearTimer(tabId);
		record.state = "destroyed";
		return true;
	}

	/** Remove the record after destroy side effects (and cleanup) completed. */
	completeDestroy(tabId: string): TabLifecycleRecord | undefined {
		const record = this.records.get(tabId);
		if (!record) return undefined;
		this.clearTimer(tabId);
		this.timerTokens.delete(tabId);
		this.records.delete(tabId);
		return { ...record };
	}

	/**
	 * Move a tab to another window. If it was active, it becomes the active tab
	 * of the target window (and the old window loses its active tab).
	 */
	migrate(tabId: string, toWindowId: number): boolean {
		const record = this.records.get(tabId);
		if (!record || record.state === "destroyed") return false;
		if (record.state === "pending-destroy") return false;

		const fromWindowId = record.windowId;
		if (fromWindowId === toWindowId) return true;

		const wasActive = record.state === "active";
		record.windowId = toWindowId;
		if (wasActive) {
			record.state = "background";
			record.previousState = "background";
			this.activate(toWindowId, tabId);
		}
		return true;
	}

	reset(): void {
		for (const tabId of this.timers.keys()) {
			this.clearTimer(tabId);
		}
		this.records.clear();
		this.timers.clear();
		this.timerTokens.clear();
	}

	private clearTimer(tabId: string): void {
		const timer = this.timers.get(tabId);
		if (timer) {
			this.scheduler.clearTimeout(timer.handle);
			this.timers.delete(tabId);
		}
		this.timerTokens.delete(tabId);
	}
}
