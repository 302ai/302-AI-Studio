import type { StorageValue } from "@302ai/unstorage";
import { createLogger } from "@shared/logger";

const logger = createLogger("state");

export interface PersistedStateBatcherOptions {
	maxBatchSize?: number;
	setItems?: (items: Array<{ key: string; value: StorageValue }>) => Promise<void>;
	setItem?: (key: string, value: StorageValue) => Promise<void>;
}

/**
 * Coalesces PersistedState writes into a single IPC call.
 *
 * Flushes are serialized through a promise chain. This matters because a full
 * batch, a microtask flush and an explicit `flush()` can all be requested in
 * the same tick; without mutual exclusion two `setItems` calls could race and
 * an older snapshot could be written after a newer one.
 */
export class PersistedStateBatcher {
	private pendingWrites = new Map<string, StorageValue>();
	private flushScheduled = false;
	private writeChain: Promise<void> = Promise.resolve();
	private readonly maxBatchSize: number;
	private readonly writeItems: (
		items: Array<{ key: string; value: StorageValue }>,
	) => Promise<void>;
	private readonly writeItem: (key: string, value: StorageValue) => Promise<void>;

	constructor(options: PersistedStateBatcherOptions = {}) {
		this.maxBatchSize = options.maxBatchSize ?? 50;
		this.writeItems =
			options.setItems ?? ((items) => window.electronAPI.storageService.setItems(items));
		this.writeItem =
			options.setItem ??
			((key, value) => window.electronAPI.storageService.setItem(key, value));
	}

	scheduleWrite(key: string, value: StorageValue): void {
		this.pendingWrites.set(key, value);
		if (this.pendingWrites.size >= this.maxBatchSize) {
			void this.flush();
			return;
		}
		if (!this.flushScheduled) {
			this.flushScheduled = true;
			queueMicrotask(() => {
				this.flushScheduled = false;
				void this.flush();
			});
		}
	}

	/**
	 * Flush all pending writes and wait for the whole queue to settle. Callers
	 * that await this observe writes ordered after every previously scheduled
	 * flush.
	 */
	flush(): Promise<void> {
		this.flushScheduled = false;
		const run = this.writeChain.then(() => this.drain());
		this.writeChain = run.catch(() => {
			// drain() isolates individual failures; keep the chain usable.
		});
		return run;
	}

	get pendingCount(): number {
		return this.pendingWrites.size;
	}

	private async drain(): Promise<void> {
		if (this.pendingWrites.size === 0) return;

		// Take a snapshot and clear synchronously. Writes scheduled while the
		// IPC call is in flight stay queued for the next drain, preserving
		// per-key ordering.
		const items = Array.from(this.pendingWrites.entries()).map(([key, value]) => ({
			key,
			value,
		}));
		this.pendingWrites.clear();

		try {
			await this.writeItems(items);
		} catch (error) {
			logger.error("[Batcher] Batch write failed, falling back to individual writes:", error);
			for (const item of items) {
				try {
					await this.writeItem(item.key, item.value);
				} catch (itemError) {
					// Failure of one item must not prevent the remaining items
					// from being retried.
					logger.error(`[Batcher] Failed to write ${item.key}:`, itemError);
				}
			}
		}
	}
}

export const batcher = new PersistedStateBatcher();
