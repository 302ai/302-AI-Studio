import type { FSWatcher } from "chokidar";
import { watch } from "chokidar";
import { relative } from "path";

import { KeyedDebouncer } from "./keyed-debouncer";

export class GlobalStorageWatcher {
	private watcher: FSWatcher | null = null;
	private subscriptions = new Map<string, Set<(key: string) => void>>();
	private readonly debouncer: KeyedDebouncer;
	private readonly debounceMs: number;

	constructor(
		private storagePath: string,
		options: { debounceMs?: number; debouncer?: KeyedDebouncer } = {},
	) {
		this.debounceMs = options.debounceMs ?? 50;
		this.debouncer = options.debouncer ?? new KeyedDebouncer(this.debounceMs);
	}

	async start(): Promise<void> {
		this.watcher = watch(this.storagePath, {
			ignoreInitial: true,
			depth: 5,
		}).on("all", (event, filePath) => {
			if (event !== "change" && event !== "add") return;
			const relativePath = relative(this.storagePath, filePath);
			const key = this.pathToKey(relativePath);
			this.notifySubscribers(key);
		});
	}

	subscribe(key: string, callback: (key: string) => void): () => void {
		if (!this.subscriptions.has(key)) {
			this.subscriptions.set(key, new Set());
		}
		this.subscriptions.get(key)!.add(callback);
		return () => {
			this.subscriptions.get(key)?.delete(callback);
			if (this.subscriptions.get(key)?.size === 0) {
				this.subscriptions.delete(key);
			}
		};
	}

	private notifySubscribers(key: string): void {
		this.debouncer.schedule(key, () => {
			const callbacks = this.subscriptions.get(key);
			if (callbacks) {
				// Copy the set: callbacks may unsubscribe during iteration.
				for (const cb of [...callbacks]) {
					cb(key);
				}
			}
		});
	}

	private pathToKey(relativePath: string): string {
		return relativePath.replace(/\\/g, "/").replace(/\//g, ":");
	}

	async dispose(): Promise<void> {
		await this.watcher?.close();
		this.watcher = null;
		this.subscriptions.clear();
		this.debouncer.dispose();
	}
}
