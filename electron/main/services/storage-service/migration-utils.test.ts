import { describe, expect, it, vi } from "vitest";

import { createMigrate, getStorageVersion, setStorageVersion } from "./migration-utils";

describe("migration-utils", () => {
	it("reads a missing or invalid version as 0", () => {
		expect(getStorageVersion(null)).toBe(0);
		expect(getStorageVersion("invalid")).toBe(0);
		expect(getStorageVersion({ value: 1 })).toBe(0);
		expect(getStorageVersion({ _version: 3 })).toBe(3);
	});

	it("adds a version without mutating the input object", () => {
		const original = { value: 1 };
		const versioned = setStorageVersion(original, 2);

		expect(versioned).toEqual({ value: 1, _version: 2 });
		expect(original).toEqual({ value: 1 });
	});

	it("returns primitives unchanged when versioning", () => {
		expect(setStorageVersion("state", 2)).toBe("state");
		expect(setStorageVersion(null, 2)).toBeNull();
	});

	it("runs all migrations from version 0 for empty state", () => {
		const migrate = createMigrate({
			0: (state) => ({ ...(state ?? {}), first: true }),
			1: (state) => ({ ...state, second: true }),
		});

		const result = migrate(null, 2);
		expect(result).toEqual({ first: true, second: true, _version: 2 });
	});

	it("upgrades only the missing versions", () => {
		const zero = vi.fn((state: Record<string, unknown>) => ({ ...state, zero: true }));
		const one = vi.fn((state: Record<string, unknown>) => ({ ...state, one: true }));
		const migrate = createMigrate<Record<string, unknown>>({ 0: zero, 1: one });

		const result = migrate({ value: "x", _version: 1 }, 2);

		expect(zero).not.toHaveBeenCalled();
		expect(one).toHaveBeenCalledTimes(1);
		expect(result).toEqual({ value: "x", one: true, _version: 2 });
	});

	it("does not downgrade newer persisted versions", () => {
		const state = { value: "future", _version: 5 };
		const migrate = createMigrate({ 0: () => ({ value: "old" }) });

		expect(migrate(state, 2)).toBe(state);
	});

	it("returns the same object when already current", () => {
		const state = { value: "current", _version: 2 };
		const migrate = createMigrate({ 0: () => ({ value: "old" }) });

		expect(migrate(state, 2)).toBe(state);
	});

	it("skips versions without a migration function", () => {
		const migrate = createMigrate({
			2: (state) => ({ ...state, migrated: true }),
		});

		expect(migrate({ _version: 0 }, 3)).toEqual({
			migrated: true,
			_version: 3,
		});
	});

	it("wraps migration failures with the failing version", () => {
		const migrate = createMigrate({
			0: () => {
				throw new Error("bad data");
			},
			1: (state) => state,
		});

		expect(() => migrate({ _version: 0 }, 2)).toThrow("Migration failed at version 0");
	});

	it("tolerates primitive persisted state by rebuilding defaults", () => {
		const migrate = createMigrate({
			0: (state) => ({ ...(state ?? {}), rebuilt: true }),
		});

		expect(migrate("corrupted", 1)).toEqual({ rebuilt: true, _version: 1 });
	});
});
