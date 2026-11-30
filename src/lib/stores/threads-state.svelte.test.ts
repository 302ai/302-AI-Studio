// @vitest-environment jsdom
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { ThreadData } from "@shared/types";

type ThreadsModule = typeof import("./threads-state.svelte");
let ThreadsStateClass: ThreadsModule["ThreadsState"];
let module: ThreadsModule;

const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

const thread = (threadId: string, isFavorite = false): ThreadData =>
	({ threadId, isFavorite, thread: { title: threadId } }) as unknown as ThreadData;

const baseDeps = (overrides: Partial<ConstructorParameters<typeof ThreadsStateClass>[0]> = {}) => ({
	getThreads: vi.fn(async () => [] as ThreadData[]),
	addFavorite: vi.fn(async () => {}),
	removeFavorite: vi.fn(async () => {}),
	renameThread: vi.fn(async () => {}),
	deleteThread: vi.fn(async () => true),
	broadcastExcludeSource: vi.fn(async () => {}),
	broadcastToAll: vi.fn(async () => {}),
	onThreadListUpdate: vi.fn(() => () => {}),
	initialThreadId: "",
	...overrides,
});

beforeAll(async () => {
	Object.assign(window, {
		thread: { id: "" },
		electronAPI: {
			threadService: {
				getThreads: vi.fn(async () => []),
				addFavorite: vi.fn(async () => {}),
				removeFavorite: vi.fn(async () => {}),
				renameThread: vi.fn(async () => {}),
				deleteThread: vi.fn(async () => true),
			},
			broadcastService: {
				broadcastExcludeSource: vi.fn(async () => {}),
				broadcastToAll: vi.fn(async () => {}),
			},
			onThreadListUpdate: vi.fn(() => () => {}),
			storageService: {
				getItem: vi.fn(async () => null),
				setItem: vi.fn(async () => {}),
				removeItem: vi.fn(async () => {}),
				clear: vi.fn(async () => {}),
				watch: vi.fn(async () => {}),
				unwatch: vi.fn(async () => {}),
				getItems: vi.fn(async () => []),
				setItems: vi.fn(async () => {}),
			},
			onPersistedStateSync: vi.fn(() => () => {}),
		},
	});
	module = await import("./threads-state.svelte");
	ThreadsStateClass = module.ThreadsState;
});

describe("ThreadsState", () => {
	it("keeps the newest result when loads resolve out of order", async () => {
		const initial = deferred<ThreadData[]>();
		const refresh = deferred<ThreadData[]>();
		const getThreads = vi
			.fn()
			.mockReturnValueOnce(initial.promise)
			.mockReturnValueOnce(refresh.promise);
		const state = new ThreadsStateClass(baseDeps({ getThreads }));

		const refreshPromise = state.refresh();
		refresh.resolve([thread("newest")]);
		await refreshPromise;
		initial.resolve([thread("stale")]);
		await Promise.resolve();
		await Promise.resolve();

		expect(state.threads.map((item) => item.threadId)).toEqual(["newest"]);
	});

	it("reloads when the main process broadcasts a thread-list update", async () => {
		let onUpdate: (() => void) | null = null;
		const getThreads = vi
			.fn()
			.mockResolvedValueOnce([thread("first")])
			.mockResolvedValueOnce([thread("second")]);
		const state = new ThreadsStateClass(
			baseDeps({
				getThreads,
				onThreadListUpdate: (callback) => {
					onUpdate = callback;
					return () => {};
				},
			}),
		);
		await Promise.resolve();
		await Promise.resolve();

		onUpdate!();
		await Promise.resolve();
		await Promise.resolve();

		expect(state.threads.map((item) => item.threadId)).toEqual(["second"]);
	});

	it("optimistically toggles favorites and rolls back on failure", async () => {
		vi.useFakeTimers();
		const addFavorite = vi.fn(async () => {
			throw new Error("ipc failed");
		});
		const state = new ThreadsStateClass(
			baseDeps({
				getThreads: vi.fn(async () => [thread("t1", false)]),
				addFavorite,
			}),
		);
		await Promise.resolve();
		await Promise.resolve();

		state.toggleFavorite("t1");
		expect(state.threads[0].isFavorite).toBe(true);

		await vi.advanceTimersByTimeAsync(100);
		expect(addFavorite).toHaveBeenCalledWith("t1");
		expect(state.threads[0].isFavorite).toBe(false);
		vi.useRealTimers();
	});

	it("debounces per thread instead of dropping other threads' toggles", async () => {
		vi.useFakeTimers();
		const addFavorite = vi.fn(async (_threadId: string) => {});
		const state = new ThreadsStateClass(
			baseDeps({
				getThreads: vi.fn(async () => [thread("t1", false), thread("t2", false)]),
				addFavorite,
			}),
		);
		await Promise.resolve();
		await Promise.resolve();

		state.toggleFavorite("t1");
		await vi.advanceTimersByTimeAsync(50);
		state.toggleFavorite("t2");
		await vi.advanceTimersByTimeAsync(100);

		expect(addFavorite.mock.calls.map(([threadId]) => threadId).sort()).toEqual(["t1", "t2"]);
		vi.useRealTimers();
	});

	it("removes deleted threads locally and broadcasts", async () => {
		const deps = baseDeps({
			getThreads: vi.fn(async () => [thread("t1"), thread("t2")]),
			initialThreadId: "t1",
		});
		const state = new ThreadsStateClass(deps);
		await Promise.resolve();
		await Promise.resolve();

		await expect(state.deleteThread("t1")).resolves.toBe(true);

		expect(state.threads.map((item) => item.threadId)).toEqual(["t2"]);
		expect(state.activeThreadId).toBe("");
		expect(deps.broadcastExcludeSource).toHaveBeenCalledWith("thread-list-updated", {});
	});

	it("unsubscribes and cancels debounce on dispose", () => {
		const unsubscribe = vi.fn();
		const state = new ThreadsStateClass(baseDeps({ onThreadListUpdate: () => unsubscribe }));
		state.dispose();
		expect(unsubscribe).toHaveBeenCalled();
	});
});
