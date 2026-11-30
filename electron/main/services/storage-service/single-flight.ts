/**
 * Minimal single-flight helper.
 *
 * Concurrent callers that use the same key share one promise. This is used for
 * storage migrations so two reads of the same legacy value cannot both run the
 * migration and write it back.
 */
export class SingleFlight {
	private readonly inFlight = new Map<string, Promise<unknown>>();

	run<T>(key: string, task: () => Promise<T>): Promise<T> {
		const existing = this.inFlight.get(key) as Promise<T> | undefined;
		if (existing) return existing;

		// Defer the task by one microtask so the map is populated before any
		// synchronous re-entrant call can observe an empty flight.
		const promise = Promise.resolve().then(task);
		this.inFlight.set(key, promise);
		void promise
			.finally(() => {
				if (this.inFlight.get(key) === promise) {
					this.inFlight.delete(key);
				}
			})
			.catch(() => {
				// The rejection is delivered to the caller that owns the promise.
			});
		return promise;
	}

	has(key: string): boolean {
		return this.inFlight.has(key);
	}

	clear(): void {
		this.inFlight.clear();
	}
}
