import { describe, expect, it } from "vitest";

import { UpdateSourceTracker } from "./update-source-tracker";

describe("UpdateSourceTracker", () => {
	it("returns the last writer for a key", () => {
		const tracker = new UpdateSourceTracker();
		tracker.record("tab-bar-state.json", 10);
		tracker.record("tab-bar-state.json", 11);

		expect(tracker.consume("tab-bar-state.json")).toBe(11);
		expect(tracker.has("tab-bar-state.json")).toBe(false);
	});

	it("returns -1 for writes that did not originate from a renderer", () => {
		const tracker = new UpdateSourceTracker();
		expect(tracker.consume("external.json")).toBe(-1);
	});

	it("preserves an origin recorded while an asynchronous read is in flight", async () => {
		const tracker = new UpdateSourceTracker();
		tracker.record("key", 1);

		// This models StorageService.watch: consume synchronously, then await
		// the storage read. A second window writes during that read.
		const firstSource = tracker.consume("key");
		const read = Promise.resolve().then(() => {
			tracker.record("key", 2);
			return "value";
		});
		await read;

		expect(firstSource).toBe(1);
		expect(tracker.has("key")).toBe(true);
		expect(tracker.consume("key")).toBe(2);
	});

	it("does not leak origins after explicit cleanup", () => {
		const tracker = new UpdateSourceTracker();
		tracker.record("a", 1);
		tracker.record("b", 2);
		expect(tracker.size).toBe(2);

		tracker.clear("a");
		expect(tracker.peek("a")).toBeUndefined();

		tracker.clearAll();
		expect(tracker.size).toBe(0);
	});
});
