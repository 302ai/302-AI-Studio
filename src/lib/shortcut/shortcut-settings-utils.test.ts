import { describe, expect, it } from "vitest";

import { migratePlatformKeys, toShortcutSyncPayload } from "./shortcut-settings-utils";

const binding = (overrides: Partial<Parameters<typeof toShortcutSyncPayload>[0][number]> = {}) => ({
	id: "newChat",
	action: "newChat" as const,
	keys: ["Cmd", "N"],
	scope: "app" as const,
	order: 1,
	version: 1,
	...overrides,
});

describe("shortcut-settings-utils", () => {
	it("serializes shortcuts with copied key arrays", () => {
		const shortcuts = [binding()];
		const payload = toShortcutSyncPayload(shortcuts);

		expect(payload).toEqual([
			{ id: "newChat", action: "newChat", keys: ["Cmd", "N"], scope: "app", order: 1 },
		]);
		expect(payload[0].keys).not.toBe(shortcuts[0].keys);
	});

	it("migrates Cmd/Option on non-Mac and reports the change", () => {
		const result = migratePlatformKeys(
			[binding({ keys: ["Cmd", "N"] }), binding({ id: "other", keys: ["Option", "K"] })],
			false,
		);

		expect(result.changed).toBe(true);
		expect(result.shortcuts.map((shortcut) => shortcut.keys)).toEqual([
			["Ctrl", "N"],
			["Alt", "K"],
		]);
	});

	it("does not rewrite keys on Mac", () => {
		const result = migratePlatformKeys([binding()], true);

		expect(result.changed).toBe(false);
		expect(result.shortcuts[0].keys).toEqual(["Cmd", "N"]);
	});

	it("returns copies even when no migration is needed", () => {
		const shortcuts = [binding({ keys: ["Ctrl", "N"] })];
		const result = migratePlatformKeys(shortcuts, false);

		expect(result.changed).toBe(false);
		expect(result.shortcuts).not.toBe(shortcuts);
		expect(result.shortcuts[0]).not.toBe(shortcuts[0]);
	});
});
