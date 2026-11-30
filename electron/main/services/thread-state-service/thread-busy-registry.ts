export interface ThreadBusyEntry {
	isBusy: boolean;
	reason?: string;
}

/**
 * In-memory busy registry with change detection.
 *
 * Keeping this pure makes the main-process busy-state contract (map contents +
 * broadcast dedupe) testable without Electron or IPC.
 */
export class ThreadBusyRegistry {
	private readonly entries = new Map<string, ThreadBusyEntry>();

	/** @returns true when the stored state actually changed. */
	set(threadId: string, entry: ThreadBusyEntry): boolean {
		if (!threadId) return false;
		const previous = this.entries.get(threadId);
		if (previous?.isBusy === entry.isBusy && previous.reason === entry.reason) {
			return false;
		}
		this.entries.set(threadId, { ...entry });
		return true;
	}

	/** @returns true when a busy entry was removed. */
	clear(threadId: string): boolean {
		return this.entries.delete(threadId);
	}

	isBusy(threadId: string): boolean {
		return this.entries.has(threadId);
	}

	get(threadId: string): ThreadBusyEntry | undefined {
		const entry = this.entries.get(threadId);
		return entry ? { ...entry } : undefined;
	}

	getBusyThreadIds(): string[] {
		return [...this.entries.keys()];
	}

	snapshot(): Record<string, ThreadBusyEntry> {
		return Object.fromEntries(
			[...this.entries.entries()].map(([threadId, entry]) => [threadId, { ...entry }]),
		);
	}

	clearAll(): void {
		this.entries.clear();
	}

	get size(): number {
		return this.entries.size;
	}
}
