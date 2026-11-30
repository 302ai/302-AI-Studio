import { describe, expect, it } from "vitest";

import { ThreadBusyRegistry } from "./thread-busy-registry";

describe("ThreadBusyRegistry", () => {
	it("reports a change only when state actually differs", () => {
		const registry = new ThreadBusyRegistry();

		expect(registry.set("t1", { isBusy: true, reason: "streaming" })).toBe(true);
		expect(registry.set("t1", { isBusy: true, reason: "streaming" })).toBe(false);
		expect(registry.set("t1", { isBusy: true, reason: "title" })).toBe(true);
		expect(registry.isBusy("t1")).toBe(true);
	});

	it("clears busy entries and reports idempotent clears", () => {
		const registry = new ThreadBusyRegistry();
		registry.set("t1", { isBusy: true });

		expect(registry.clear("t1")).toBe(true);
		expect(registry.clear("t1")).toBe(false);
		expect(registry.isBusy("t1")).toBe(false);
	});

	it("ignores empty thread ids", () => {
		const registry = new ThreadBusyRegistry();
		expect(registry.set("", { isBusy: true })).toBe(false);
		expect(registry.size).toBe(0);
	});

	it("returns defensive snapshots and ids", () => {
		const registry = new ThreadBusyRegistry();
		registry.set("t1", { isBusy: true, reason: "streaming" });
		registry.set("t2", { isBusy: true });

		const snapshot = registry.snapshot();
		snapshot.t1.reason = "mutated";
		expect(registry.get("t1")?.reason).toBe("streaming");

		expect(registry.getBusyThreadIds()).toEqual(["t1", "t2"]);
		registry.clearAll();
		expect(registry.size).toBe(0);
	});
});
