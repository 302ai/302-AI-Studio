import type { Tab } from "@shared/storage/tab";
import { describe, expect, it } from "vitest";

import { activateOnlyTab, removeTabFromList } from "./tab-state-utils";

const tab = (id: string, active: boolean): Tab => ({
	id,
	title: id,
	href: `/chat/${id}`,
	type: "chat",
	active,
	threadId: `thread-${id}`,
});

describe("tab-state-utils", () => {
	it("activates the tab at the removed index when the active tab closes", () => {
		const tabs = [tab("a", false), tab("b", true), tab("c", false)];
		const result = removeTabFromList(tabs, "b");

		expect(result.removedIndex).toBe(1);
		expect(result.removedWasActive).toBe(true);
		expect(result.newActiveTabId).toBe("c");
		expect(result.tabs.map((item) => [item.id, item.active])).toEqual([
			["a", false],
			["c", true],
		]);
	});

	it("falls back to the last tab when removing the final active tab", () => {
		const tabs = [tab("a", false), tab("b", true)];
		const result = removeTabFromList(tabs, "b");

		expect(result.newActiveTabId).toBe("a");
		expect(result.tabs).toEqual([tab("a", true)]);
	});

	it("preserves the active tab when removing an inactive tab", () => {
		const tabs = [tab("a", true), tab("b", false), tab("c", false)];
		const result = removeTabFromList(tabs, "c");

		expect(result.removedWasActive).toBe(false);
		expect(result.newActiveTabId).toBeNull();
		expect(result.tabs.map((item) => [item.id, item.active])).toEqual([
			["a", true],
			["b", false],
		]);
	});

	it("returns an unchanged copy for unknown ids", () => {
		const tabs = [tab("a", true)];
		const result = removeTabFromList(tabs, "missing");

		expect(result.removedIndex).toBe(-1);
		expect(result.tabs).toEqual(tabs);
		expect(result.tabs).not.toBe(tabs);
	});

	it("does not mutate the input array or tab objects", () => {
		const tabs = [tab("a", true), tab("b", false)];
		removeTabFromList(tabs, "a");

		expect(tabs).toEqual([tab("a", true), tab("b", false)]);
	});

	it("activates exactly one tab", () => {
		const tabs = [tab("a", true), tab("b", false)];
		const result = activateOnlyTab(tabs, "b");

		expect(result.map((item) => [item.id, item.active])).toEqual([
			["a", false],
			["b", true],
		]);
		expect(tabs[0].active).toBe(true);
	});
});
