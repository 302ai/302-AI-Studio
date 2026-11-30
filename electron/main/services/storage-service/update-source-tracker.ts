/**
 * Tracks which renderer last wrote a storage key so the main-process watcher
 * can exclude that renderer from the echo broadcast.
 *
 * The important invariant is that a source is *consumed synchronously* before
 * the asynchronous storage read. If a new write arrives while the read is in
 * flight it records a fresh entry for the same key; that entry must survive so
 * the next watcher callback still knows its origin. Deleting after the read is
 * what caused multi-window broadcast loops.
 */
export interface UpdateSourceEntry {
	sourceWebContentsId: number;
	sequence: number;
}

export interface UpdateSourceTrackerOptions {
	/** Source used when no write was recorded for a key. */
	unknownSourceId?: number;
}

export class UpdateSourceTracker {
	private readonly entries = new Map<string, UpdateSourceEntry>();
	private readonly unknownSourceId: number;
	private nextSequence = 1;

	constructor(options: UpdateSourceTrackerOptions = {}) {
		this.unknownSourceId = options.unknownSourceId ?? -1;
	}

	/** Record a renderer-originated write. Latest write wins. */
	record(key: string, sourceWebContentsId: number): UpdateSourceEntry {
		const entry = { sourceWebContentsId, sequence: this.nextSequence++ };
		this.entries.set(key, entry);
		return entry;
	}

	/**
	 * Atomically take the origin of the last write for `key`.
	 * Returns the configured unknown source when no write was recorded.
	 */
	consume(key: string): number {
		const entry = this.entries.get(key);
		if (!entry) return this.unknownSourceId;
		this.entries.delete(key);
		return entry.sourceWebContentsId;
	}

	peek(key: string): UpdateSourceEntry | undefined {
		const entry = this.entries.get(key);
		return entry ? { ...entry } : undefined;
	}

	has(key: string): boolean {
		return this.entries.has(key);
	}

	clear(key: string): void {
		this.entries.delete(key);
	}

	clearAll(): void {
		this.entries.clear();
	}

	get size(): number {
		return this.entries.size;
	}
}
