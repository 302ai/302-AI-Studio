/**
 * Pure window-close orchestration helpers.
 *
 * Keeping the "hide vs cleanup vs transfer-main-window" decision outside the
 * Electron service makes multi-window shutdown behavior deterministic and
 * testable with fake window ids.
 */

export interface WindowCloseSnapshot {
	windowId: number;
	/** Live (non-destroyed, non-closing) window ids, including `windowId`. */
	windowIds: number[];
	mainWindowId: number | null;
	isMac: boolean;
	isQuitting: boolean;
}

export interface WindowCloseDecision {
	kind: "hide" | "close";
	/** Remove tabs/window storage before destroying the window. */
	removeTabs: boolean;
	/** Delete private-chat data before destroying the window. */
	cleanupPrivateChats: boolean;
	/** New main window when the main window is closing with siblings left. */
	successorWindowId: number | null;
}

export function decideWindowClose(snapshot: WindowCloseSnapshot): WindowCloseDecision {
	const windowIds = snapshot.windowIds.filter((id) => id !== snapshot.windowId);
	const isLastWindow = windowIds.length === 0;
	const isMainWindow = snapshot.mainWindowId === snapshot.windowId;

	if (isLastWindow && snapshot.isMac && !snapshot.isQuitting) {
		return {
			kind: "hide",
			removeTabs: false,
			cleanupPrivateChats: false,
			successorWindowId: null,
		};
	}

	const successorWindowId = isMainWindow && windowIds.length > 0 ? (windowIds[0] ?? null) : null;

	const removeTabs = !snapshot.isQuitting && (!isMainWindow || snapshot.windowIds.length > 1);
	const cleanupPrivateChats = !snapshot.isQuitting;

	return {
		kind: "close",
		removeTabs,
		cleanupPrivateChats,
		successorWindowId,
	};
}

/**
 * Re-entrancy guard for async close handlers: `begin` returns false when the
 * same window is already being closed, so listeners cannot run cleanup twice.
 */
export class WindowCloseGuard {
	private readonly closing = new Set<number>();

	begin(windowId: number): boolean {
		if (this.closing.has(windowId)) return false;
		this.closing.add(windowId);
		return true;
	}

	end(windowId: number): void {
		this.closing.delete(windowId);
	}

	isClosing(windowId: number): boolean {
		return this.closing.has(windowId);
	}

	clear(): void {
		this.closing.clear();
	}
}
