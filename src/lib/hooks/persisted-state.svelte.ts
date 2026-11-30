import { createLogger } from "@shared/logger";

const logger = createLogger("state");

import type { StorageValue } from "@302ai/unstorage";
import { isEqual } from "es-toolkit";
import superjson from "superjson";
import { createSubscriber } from "svelte/reactivity";
import { batcher } from "./persisted-state-batcher";

const { onPersistedStateSync } = window.electronAPI;

class ElectronStorageAdapter<T extends StorageValue> {
	private storageService = window.electronAPI.storageService;
	private useBatching: boolean;

	constructor(useBatching: boolean = true) {
		this.useBatching = useBatching;
	}

	async getItemAsync(key: string): Promise<T | null> {
		return (await this.storageService.getItem(key)) as T;
	}

	async setItemAsync(key: string, value: T | null): Promise<void> {
		const serializedValue = value ? (superjson.parse(superjson.stringify(value)) as T) : value;
		if (this.useBatching) {
			batcher.scheduleWrite(key, serializedValue);
		} else {
			await this.storageService.setItem(key, serializedValue);
		}
	}

	async setItemDirectAsync(key: string, value: T | null): Promise<void> {
		const serializedValue = value ? (superjson.parse(superjson.stringify(value)) as T) : value;
		await this.storageService.setItem(key, serializedValue);
	}

	async removeItemAsync(key: string): Promise<void> {
		await this.storageService.removeItem(key, {});
	}

	async clearAsync(): Promise<void> {
		await this.storageService.clear("");
	}

	async watch(key: string): Promise<void> {
		await this.storageService.watch(key);
	}
}

function proxy<T>(
	value: unknown,
	root: T | undefined,
	proxies: WeakMap<WeakKey, unknown>,
	subscribe: VoidFunction | undefined,
	update: VoidFunction | undefined,
	store: (root?: T | undefined) => void,
): T {
	if (value === null || typeof value !== "object") {
		return value as T;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== null && proto !== Object.prototype && !Array.isArray(value)) {
		return value as T;
	}
	let p = proxies.get(value);
	if (!p) {
		p = new Proxy(value, {
			get: (target, property) => {
				subscribe?.();
				return proxy(
					Reflect.get(target, property),
					root,
					proxies,
					subscribe,
					update,
					store,
				);
			},
			set: (target, property, value) => {
				update?.();
				Reflect.set(target, property, value);
				store(root);
				return true;
			},
		});
		proxies.set(value, p);
	}
	return p as T;
}

export class PersistedState<T extends StorageValue> {
	#current: T | undefined;
	#key: string;
	#storage?: ElectronStorageAdapter<T>;
	#subscribe?: VoidFunction;
	#update: VoidFunction | undefined;
	#proxies = new WeakMap();
	#isHydrated = $state(false);
	#storeTimeoutId: ReturnType<typeof setTimeout> | null = null;
	#idleCallbackId: number | null = null;
	#storeGeneration = 0;
	#flushChain: Promise<void> = Promise.resolve();
	#hasLocalChanges = false;
	#storeDebounceMs: number;
	#debounce: boolean;

	constructor(
		key: string,
		initialValue: T,
		debounce: boolean = false,
		debounceMs: number = 300,
		useBatching: boolean = true,
	) {
		this.#current = initialValue;
		this.#key = key;
		this.#storage = new ElectronStorageAdapter<T>(useBatching);
		this.#storeDebounceMs = debounceMs;
		this.#debounce = debounce;

		this.#hydratePersistState(key, initialValue);

		this.#subscribe = createSubscriber((update) => {
			this.#update = update;

			this.#storage?.watch(key);

			const unsubscribe = onPersistedStateSync<T>(key, (newValue) => {
				if (isEqual(newValue, this.#current)) return;
				this.#current = newValue;
				this.#update?.();
			});

			return () => {
				this.#update = undefined;
				unsubscribe?.();
				// Never leave a debounce/idle callback behind, and do not lose
				// the last local change when the component is destroyed.
				this.#cancelScheduledStore();
				void this.#storage
					?.setItemAsync(this.#key, this.#current ?? null)
					.catch((error) => {
						logger.error(
							`Error when flushing persisted store "${this.#key}" on dispose`,
							error,
						);
					});
			};
		});
	}

	get current(): T {
		this.#subscribe?.();
		const root = this.#current;
		return proxy(
			root,
			root,
			this.#proxies,
			this.#subscribe?.bind(this),
			this.#update?.bind(this),
			this.#store.bind(this),
		);
	}

	get isHydrated(): boolean {
		return this.#isHydrated;
	}

	get snapshot(): T {
		return this.#current as T;
	}

	set current(newValue: T) {
		this.#current = newValue;
		this.#store(newValue);
		this.#update?.();
	}

	async #hydratePersistState(key: string, initialValue: T): Promise<void> {
		try {
			const electronStorage = this.#storage;
			let existingValue = (await electronStorage?.getItemAsync(key)) as T | null;
			if (existingValue == null) {
				// Do not clobber a local change made while hydration was in
				// flight; the pending store already contains the newer value.
				if (!this.#hasLocalChanges) {
					await electronStorage?.setItemAsync(key, initialValue);
				}
				this.#isHydrated = true;
				return;
			}

			// Handle object format conversion to array for app-providers
			if (
				key === "app-providers" &&
				existingValue &&
				typeof existingValue === "object" &&
				!Array.isArray(existingValue)
			) {
				logger.info(`Converting app-providers from object to array format`);
				const converted = Object.values(existingValue).filter(
					(p: object) => p !== null && typeof p === "object" && "apiType" in p,
				);
				existingValue = converted as T;
				// Save the converted value back to storage
				await electronStorage?.setItemAsync(key, existingValue);
			}

			if (!this.#hasLocalChanges && !isEqual(existingValue, this.#current)) {
				this.#current = existingValue;
				this.#update?.();
			}
			this.#hasLocalChanges = false;
			this.#isHydrated = true;
		} catch (error) {
			logger.error(
				`Error hydrate persisted state from Electron storage for key "${key}":`,
				error,
			);
			this.#current = initialValue;
			this.#isHydrated = true;
		}
	}

	#store(value: T | undefined | null): void {
		this.#hasLocalChanges = true;
		if (!this.#debounce) {
			// Invalidate any idle/debounced callback from a previous store.
			this.#storeGeneration++;
			this.#storage?.setItemAsync(this.#key, value ?? null).catch((error) => {
				logger.debug("Value", value);
				logger.error(
					`Error when writing value from persisted store "${this.#key}" to Electron storage`,
					error,
				);
			});
			return;
		}
		// Clear existing timeout
		if (this.#storeTimeoutId !== null) {
			clearTimeout(this.#storeTimeoutId);
		}
		if (this.#idleCallbackId !== null && typeof cancelIdleCallback !== "undefined") {
			cancelIdleCallback(this.#idleCallbackId);
			this.#idleCallbackId = null;
		}

		const generation = ++this.#storeGeneration;

		// Set new debounced store
		this.#storeTimeoutId = setTimeout(() => {
			this.#storeTimeoutId = null;
			if (generation !== this.#storeGeneration) return;

			const write = () => {
				this.#idleCallbackId = null;
				if (generation !== this.#storeGeneration) return;
				this.#storage?.setItemAsync(this.#key, value ?? null).catch((error) => {
					logger.debug("Value", value);
					logger.error(
						`Error when writing value from persisted store "${this.#key}" to Electron storage`,
						error,
					);
				});
			};
			if (typeof requestIdleCallback !== "undefined") {
				this.#idleCallbackId = requestIdleCallback(write, { timeout: 1500 });
			} else {
				write();
			}
		}, this.#storeDebounceMs);
	}

	/** Cancel any pending debounce/idle store without writing. */
	#cancelScheduledStore(): void {
		this.#storeGeneration++;
		if (this.#storeTimeoutId !== null) {
			clearTimeout(this.#storeTimeoutId);
			this.#storeTimeoutId = null;
		}
		if (this.#idleCallbackId !== null && typeof cancelIdleCallback !== "undefined") {
			cancelIdleCallback(this.#idleCallbackId);
			this.#idleCallbackId = null;
		}
	}

	// Force immediate storage without debounce
	async flush(): Promise<void> {
		this.#cancelScheduledStore();

		// Capture the snapshot at call time. Concurrent flushes are chained so
		// an earlier call can never write after a later one.
		const snapshot = this.#current ?? null;
		const run = this.#flushChain.then(async () => {
			await batcher.flush();
			await this.#storage?.setItemDirectAsync(this.#key, snapshot);
		});
		this.#flushChain = run.catch(() => {
			// Error is reported by the owner of this flush call below.
		});

		try {
			await run;
		} catch (error) {
			logger.error(
				`Error when flushing persisted store "${this.#key}" to Electron storage`,
				error,
			);
		}
	}

	// Force refresh from storage (useful after main process updates)
	async refresh(): Promise<void> {
		try {
			const existingValue = await this.#storage?.getItemAsync(this.#key);
			if (existingValue != null && !isEqual(existingValue, this.#current)) {
				this.#current = existingValue;
				this.#update?.();
			}
		} catch (error) {
			logger.error(
				`Error when refreshing persisted store "${this.#key}" from Electron storage`,
				error,
			);
		}
	}
}
