/**
 * Per-key debouncer used by the filesystem watcher. Keeping it standalone makes
 * the debounce behavior deterministic under fake timers and guarantees that
 * dispose() cancels every pending callback (no post-dispose broadcasts).
 */
export type DebounceTimerHandle = ReturnType<typeof setTimeout>;

export interface KeyedDebouncerOptions {
	setTimeoutFn?: typeof setTimeout;
	clearTimeoutFn?: typeof clearTimeout;
}

export class KeyedDebouncer {
	private readonly timers = new Map<string, DebounceTimerHandle>();
	private readonly delayMs: number;
	private readonly setTimeoutFn: typeof setTimeout;
	private readonly clearTimeoutFn: typeof clearTimeout;

	constructor(delayMs: number, options: KeyedDebouncerOptions = {}) {
		this.delayMs = delayMs;
		this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
		this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
	}

	schedule(key: string, callback: () => void): void {
		const existing = this.timers.get(key);
		if (existing) {
			this.clearTimeoutFn(existing);
		}
		const handle = this.setTimeoutFn(() => {
			if (this.timers.get(key) !== handle) return;
			this.timers.delete(key);
			callback();
		}, this.delayMs);
		this.timers.set(key, handle);
	}

	cancel(key: string): void {
		const handle = this.timers.get(key);
		if (!handle) return;
		this.clearTimeoutFn(handle);
		this.timers.delete(key);
	}

	dispose(): void {
		for (const handle of this.timers.values()) {
			this.clearTimeoutFn(handle);
		}
		this.timers.clear();
	}

	get size(): number {
		return this.timers.size;
	}
}
