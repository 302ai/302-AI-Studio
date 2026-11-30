// @vitest-environment jsdom
import { beforeAll, describe, expect, it, vi } from "vitest";

type BusyEvent = { threadId: string; isBusy: boolean; reason?: string };
type BusyStateValue = { isBusy: boolean; reason?: string };
type BusyCallback = (event: BusyEvent) => void;

let ThreadBusyStateClass: typeof import("./thread-busy-state.svelte").ThreadBusyState;

const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

beforeAll(async () => {
	Object.assign(window, {
		electronAPI: {
			threadStateService: { getBusyThreads: vi.fn(async () => ({})) },
			onThreadBusyStateChanged: vi.fn(() => () => {}),
		},
	});
	const module = await import("./thread-busy-state.svelte");
	ThreadBusyStateClass = module.ThreadBusyState;
});

describe("ThreadBusyState", () => {
	it("applies the initial snapshot", async () => {
		const state = new ThreadBusyStateClass({
			getBusyThreads: async () => ({ t1: { isBusy: true, reason: "streaming" } }),
			onThreadBusyStateChanged: () => () => {},
		});

		await Promise.resolve();
		await Promise.resolve();

		expect(state.isBusy("t1")).toBe(true);
		expect(state.getReason("t1")).toBe("streaming");
	});

	it("does not let a stale snapshot resurrect a thread that became idle", async () => {
		const snapshot = deferred<Record<string, BusyStateValue> | null>();
		let callback: BusyCallback | null = null;

		const state = new ThreadBusyStateClass({
			getBusyThreads: () => snapshot.promise,
			onThreadBusyStateChanged: (cb) => {
				callback = cb;
				return () => {};
			},
		});

		callback!({ threadId: "t1", isBusy: false });
		snapshot.resolve({
			t1: { isBusy: true },
			t2: { isBusy: true },
		});
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();

		expect(state.isBusy("t1")).toBe(false);
		expect(state.isBusy("t2")).toBe(true);
	});

	it("keeps events that arrive after the snapshot and unsubscribes on dispose", async () => {
		const unsubscribe = vi.fn();
		let callback: BusyCallback | null = null;

		const state = new ThreadBusyStateClass({
			getBusyThreads: async () => ({}),
			onThreadBusyStateChanged: (cb) => {
				callback = cb;
				return unsubscribe;
			},
		});
		await Promise.resolve();

		callback!({ threadId: "t1", isBusy: true, reason: "title" });
		expect(state.isBusy("t1")).toBe(true);
		expect(state.getReason("t1")).toBe("title");

		callback!({ threadId: "t1", isBusy: false });
		expect(state.isBusy("t1")).toBe(false);

		state.dispose();
		expect(unsubscribe).toHaveBeenCalled();
	});

	it("returns false/undefined for missing ids", () => {
		const state = new ThreadBusyStateClass({
			getBusyThreads: async () => ({}),
			onThreadBusyStateChanged: () => () => {},
		});
		expect(state.isBusy(undefined)).toBe(false);
		expect(state.getReason("missing")).toBeUndefined();
	});
});
