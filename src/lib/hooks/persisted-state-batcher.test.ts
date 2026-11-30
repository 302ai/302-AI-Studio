import { describe, expect, it, vi } from "vitest";

import { PersistedStateBatcher } from "./persisted-state-batcher";

const flushMicrotasks = async () => {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
};

const deferred = () => {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

describe("PersistedStateBatcher", () => {
	it("deduplicates writes and keeps the newest value per key", async () => {
		const setItems = vi.fn(async () => {});
		const batcher = new PersistedStateBatcher({ setItems, maxBatchSize: 10 });

		batcher.scheduleWrite("a", 1);
		batcher.scheduleWrite("b", 2);
		batcher.scheduleWrite("a", 3);
		await batcher.flush();

		expect(setItems).toHaveBeenCalledTimes(1);
		expect(setItems).toHaveBeenCalledWith([
			{ key: "a", value: 3 },
			{ key: "b", value: 2 },
		]);
		expect(batcher.pendingCount).toBe(0);
	});

	it("flushes automatically on the next microtask", async () => {
		const setItems = vi.fn(async () => {});
		const batcher = new PersistedStateBatcher({ setItems, maxBatchSize: 50 });

		batcher.scheduleWrite("a", 1);
		expect(setItems).not.toHaveBeenCalled();

		await flushMicrotasks();
		expect(setItems).toHaveBeenCalledWith([{ key: "a", value: 1 }]);
	});

	it("flushes when the batch size is reached", async () => {
		const setItems = vi.fn(async () => {});
		const batcher = new PersistedStateBatcher({ setItems, maxBatchSize: 2 });

		batcher.scheduleWrite("a", 1);
		batcher.scheduleWrite("b", 2);
		await flushMicrotasks();

		expect(setItems).toHaveBeenCalledTimes(1);
		expect(setItems).toHaveBeenCalledWith([
			{ key: "a", value: 1 },
			{ key: "b", value: 2 },
		]);
	});

	it("serializes concurrent flushes and preserves write order", async () => {
		const gates: Array<ReturnType<typeof deferred>> = [];
		let activeCalls = 0;
		let maxActiveCalls = 0;
		const calls: Array<Array<{ key: string; value: unknown }>> = [];

		const batcher = new PersistedStateBatcher({
			maxBatchSize: 50,
			setItems: async (items) => {
				calls.push(items);
				activeCalls++;
				maxActiveCalls = Math.max(maxActiveCalls, activeCalls);
				const gate = deferred();
				gates.push(gate);
				await gate.promise;
				activeCalls--;
			},
		});

		batcher.scheduleWrite("a", 1);
		const first = batcher.flush();
		await flushMicrotasks();
		expect(calls).toEqual([[{ key: "a", value: 1 }]]);

		batcher.scheduleWrite("a", 2);
		const second = batcher.flush();

		gates[0].resolve();
		await first;
		await flushMicrotasks();
		expect(calls).toEqual([[{ key: "a", value: 1 }], [{ key: "a", value: 2 }]]);

		gates[1].resolve();
		await second;

		expect(maxActiveCalls).toBe(1);
	});

	it("does not lose writes scheduled while a flush is in flight", async () => {
		const gate = deferred();
		const calls: Array<Array<{ key: string; value: unknown }>> = [];
		const batcher = new PersistedStateBatcher({
			maxBatchSize: 50,
			setItems: async (items) => {
				calls.push(items);
				await gate.promise;
			},
		});

		batcher.scheduleWrite("a", 1);
		const first = batcher.flush();
		await flushMicrotasks();

		batcher.scheduleWrite("b", 2);
		const second = batcher.flush();
		gate.resolve();
		await first;
		await second;

		expect(calls).toEqual([[{ key: "a", value: 1 }], [{ key: "b", value: 2 }]]);
	});

	it("falls back to isolated per-item writes when the batch fails", async () => {
		const setItems = vi.fn(async () => {
			throw new Error("batch failed");
		});
		const setItem = vi.fn(async (key: string) => {
			if (key === "b") throw new Error("still failing");
		});
		const batcher = new PersistedStateBatcher({ setItems, setItem, maxBatchSize: 50 });

		batcher.scheduleWrite("a", 1);
		batcher.scheduleWrite("b", 2);
		batcher.scheduleWrite("c", 3);

		await expect(batcher.flush()).resolves.toBeUndefined();

		expect(setItems).toHaveBeenCalledTimes(1);
		expect(setItem.mock.calls.map(([key]) => key)).toEqual(["a", "b", "c"]);
		expect(batcher.pendingCount).toBe(0);
	});

	it("keeps the queue usable after a failed batch", async () => {
		let attempt = 0;
		const setItems = vi.fn(async () => {
			attempt++;
			if (attempt === 1) throw new Error("first batch failed");
		});
		const setItem = vi.fn(async () => {});
		const batcher = new PersistedStateBatcher({ setItems, setItem, maxBatchSize: 50 });

		batcher.scheduleWrite("a", 1);
		await batcher.flush();

		batcher.scheduleWrite("a", 2);
		await batcher.flush();

		expect(setItems).toHaveBeenCalledTimes(2);
		expect(setItem).toHaveBeenCalledTimes(1);
		expect(setItem).toHaveBeenCalledWith("a", 1);
	});
});
