import { describe, expect, it, vi } from "vitest";

import { SingleFlight } from "./single-flight";

describe("SingleFlight", () => {
	it("runs concurrent tasks for the same key exactly once", async () => {
		const flight = new SingleFlight();
		const task = vi.fn(async () => {
			await Promise.resolve();
			return "migrated";
		});

		const [first, second, third] = await Promise.all([
			flight.run("state.json", task),
			flight.run("state.json", task),
			flight.run("state.json", task),
		]);

		expect(task).toHaveBeenCalledTimes(1);
		expect(first).toBe("migrated");
		expect(second).toBe("migrated");
		expect(third).toBe("migrated");
	});

	it("allows a new run after the previous one settles", async () => {
		const flight = new SingleFlight();
		const task = vi.fn(async () => "value");

		await flight.run("key", task);
		await flight.run("key", task);

		expect(task).toHaveBeenCalledTimes(2);
	});

	it("allows a new run after a failure and propagates the error", async () => {
		const flight = new SingleFlight();
		const failing = vi.fn(async () => {
			throw new Error("boom");
		});

		await expect(flight.run("key", failing)).rejects.toThrow("boom");
		expect(flight.has("key")).toBe(false);

		await expect(flight.run("key", async () => "ok")).resolves.toBe("ok");
	});

	it("isolates different keys", async () => {
		const flight = new SingleFlight();
		const first = vi.fn(async () => "a");
		const second = vi.fn(async () => "b");

		const [a, b] = await Promise.all([flight.run("a", first), flight.run("b", second)]);

		expect(a).toBe("a");
		expect(b).toBe("b");
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).toHaveBeenCalledTimes(1);
	});
});
