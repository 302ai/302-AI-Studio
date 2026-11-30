import { afterEach, describe, expect, it, vi } from "vitest";

import { KeyedDebouncer } from "./keyed-debouncer";

describe("KeyedDebouncer", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("coalesces rapid events for the same key", () => {
		vi.useFakeTimers();
		const debouncer = new KeyedDebouncer(50);
		const callback = vi.fn();

		debouncer.schedule("a", callback);
		vi.advanceTimersByTime(20);
		debouncer.schedule("a", callback);
		vi.advanceTimersByTime(49);
		expect(callback).not.toHaveBeenCalled();

		vi.advanceTimersByTime(1);
		expect(callback).toHaveBeenCalledTimes(1);
	});

	it("keeps different keys independent", () => {
		vi.useFakeTimers();
		const debouncer = new KeyedDebouncer(50);
		const first = vi.fn();
		const second = vi.fn();

		debouncer.schedule("a", first);
		debouncer.schedule("b", second);
		vi.advanceTimersByTime(50);

		expect(first).toHaveBeenCalledTimes(1);
		expect(second).toHaveBeenCalledTimes(1);
	});

	it("cancel prevents a pending callback", () => {
		vi.useFakeTimers();
		const debouncer = new KeyedDebouncer(50);
		const callback = vi.fn();

		debouncer.schedule("a", callback);
		debouncer.cancel("a");
		vi.advanceTimersByTime(100);

		expect(callback).not.toHaveBeenCalled();
		expect(debouncer.size).toBe(0);
	});

	it("dispose cancels every pending callback", () => {
		vi.useFakeTimers();
		const debouncer = new KeyedDebouncer(50);
		const callback = vi.fn();

		debouncer.schedule("a", callback);
		debouncer.schedule("b", callback);
		debouncer.dispose();
		vi.advanceTimersByTime(100);

		expect(callback).not.toHaveBeenCalled();
		expect(debouncer.size).toBe(0);
	});
});
