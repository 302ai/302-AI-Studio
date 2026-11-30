// @vitest-environment jsdom
import type { StorageValue } from "@302ai/unstorage";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type TestValue = Record<string, unknown>;

const createStorageMock = () => ({
	getItem: vi.fn(async (_key: string): Promise<StorageValue | null> => null),
	setItem: vi.fn(async (_key: string, _value: StorageValue): Promise<void> => {}),
	removeItem: vi.fn(async () => {}),
	clear: vi.fn(async () => {}),
	getKeys: vi.fn(async () => []),
	getItems: vi.fn(async () => []),
	setItems: vi.fn(async () => {}),
	watch: vi.fn(async () => {}),
	unwatch: vi.fn(async () => {}),
});

let storage: ReturnType<typeof createStorageMock>;
let PersistedStateClass: typeof import("./persisted-state.svelte").PersistedState;

const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

beforeAll(async () => {
	storage = createStorageMock();
	const electronAPI = {
		storageService: storage,
		onPersistedStateSync: vi.fn(() => () => {}),
	};
	Object.assign(window, { electronAPI });
	const module = await import("./persisted-state.svelte");
	PersistedStateClass = module.PersistedState;
});

beforeEach(() => {
	vi.clearAllMocks();
	storage.getItem.mockResolvedValue(null);
	storage.setItem.mockResolvedValue(undefined);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const settleHydration = async () => {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
};

describe("PersistedState", () => {
	it("writes the initial value during hydration when storage is empty", async () => {
		const state = new PersistedStateClass<TestValue>("hydrate", { count: 0 }, false, 0, false);
		await settleHydration();

		expect(state.snapshot).toEqual({ count: 0 });
		expect(storage.setItem).toHaveBeenCalledWith("hydrate", { count: 0 });
		expect(state.isHydrated).toBe(true);
	});

	it("does not clobber a local change made while hydration is in flight", async () => {
		const read = deferred<StorageValue | null>();
		storage.getItem.mockReturnValueOnce(read.promise);

		const state = new PersistedStateClass<TestValue>("race", { count: 0 }, false, 0, false);
		state.current = { count: 5 };
		read.resolve({ count: 9 });
		await settleHydration();

		expect(state.snapshot).toEqual({ count: 5 });
		expect(storage.setItem).not.toHaveBeenCalledWith("race", { count: 9 });
	});

	it("debounces writes and coalesces rapid changes", async () => {
		vi.useFakeTimers();
		const state = new PersistedStateClass<TestValue>(
			"debounced",
			{ count: 0 },
			true,
			50,
			false,
		);
		await settleHydration();
		storage.setItem.mockClear();

		state.current = { count: 1 };
		vi.advanceTimersByTime(25);
		state.current = { count: 2 };
		vi.advanceTimersByTime(49);
		expect(storage.setItem).not.toHaveBeenCalled();

		vi.advanceTimersByTime(1);
		expect(storage.setItem).toHaveBeenCalledTimes(1);
		expect(storage.setItem).toHaveBeenLastCalledWith("debounced", { count: 2 });
	});

	it("flush cancels the debounce timer and writes the newest value immediately", async () => {
		vi.useFakeTimers();
		const state = new PersistedStateClass<TestValue>("flush", { count: 0 }, true, 100, false);
		await settleHydration();
		storage.setItem.mockClear();

		state.current = { count: 1 };
		await state.flush();
		expect(storage.setItem).toHaveBeenLastCalledWith("flush", { count: 1 });

		vi.advanceTimersByTime(200);
		expect(storage.setItem).toHaveBeenCalledTimes(1);
	});

	it("drops a queued idle callback superseded by a newer write", async () => {
		vi.useFakeTimers();
		const idleCallbacks = new Map<number, () => void>();
		let nextIdleId = 1;
		vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
			const id = nextIdleId++;
			idleCallbacks.set(id, callback);
			return id;
		});
		vi.stubGlobal("cancelIdleCallback", (id: number) => {
			idleCallbacks.delete(id);
		});

		const state = new PersistedStateClass<TestValue>("idle", { count: 0 }, true, 10, false);
		await settleHydration();
		storage.setItem.mockClear();

		state.current = { count: 1 };
		vi.advanceTimersByTime(10);
		expect(idleCallbacks.size).toBe(1);

		state.current = { count: 2 };
		expect(idleCallbacks.size).toBe(0);

		vi.advanceTimersByTime(10);
		for (const callback of idleCallbacks.values()) callback();

		expect(storage.setItem).toHaveBeenCalledTimes(1);
		expect(storage.setItem).toHaveBeenLastCalledWith("idle", { count: 2 });
	});

	it("serializes concurrent flushes so the newest snapshot wins", async () => {
		const gates = [deferred<void>(), deferred<void>()];
		let callIndex = 0;
		storage.setItem.mockImplementation(async () => {
			await gates[callIndex++].promise;
		});

		const state = new PersistedStateClass<TestValue>(
			"ordered",
			{ count: 0 },
			true,
			10_000,
			false,
		);
		await settleHydration();
		storage.setItem.mockClear();
		callIndex = 0;

		state.current = { count: 1 };
		const first = state.flush();
		state.current = { count: 2 };
		const second = state.flush();

		gates[0].resolve();
		await first;
		gates[1].resolve();
		await second;

		expect(storage.setItem.mock.calls).toEqual([
			["ordered", { count: 1 }],
			["ordered", { count: 2 }],
		]);
	});
});
