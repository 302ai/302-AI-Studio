import { describe, expect, it } from "vitest";

import { LRUTabManager, type TabUsageMetrics } from "./lru-tab-manager";

const metric = (
	tabId: string,
	lastAccessTime: number,
	overrides: Partial<TabUsageMetrics> = {},
): TabUsageMetrics => ({
	tabId,
	lastAccessTime,
	isBusy: false,
	isActive: false,
	...overrides,
});

describe("LRUTabManager", () => {
	it("does not evict when the background quota is not exceeded", () => {
		const metrics = [metric("a", 1), metric("b", 2)];

		expect(LRUTabManager.calculateEvictions(metrics, 5)).toEqual([]);
	});

	it("evicts the oldest background tabs first", () => {
		const metrics = [
			metric("newest", 30),
			metric("oldest", 10),
			metric("middle", 20),
			metric("active", 1, { isActive: true }),
			metric("busy", 2, { isBusy: true }),
		];

		expect(LRUTabManager.calculateEvictions(metrics, 1)).toEqual(["oldest", "middle"]);
	});

	it("never evicts active or busy tabs even if they are oldest", () => {
		const metrics = [
			metric("active", 0, { isActive: true }),
			metric("busy", 0, { isBusy: true }),
			metric("idle-1", 1),
			metric("idle-2", 2),
		];

		expect(LRUTabManager.calculateEvictions(metrics, 0)).toEqual(["idle-1", "idle-2"]);
	});

	it("does not mutate the caller's metrics array", () => {
		const metrics = [metric("b", 20), metric("a", 10), metric("c", 30)];
		const originalOrder = metrics.map((entry) => entry.tabId);

		LRUTabManager.calculateEvictions(metrics, 0);

		expect(metrics.map((entry) => entry.tabId)).toEqual(originalOrder);
	});
});
