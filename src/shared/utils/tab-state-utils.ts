import type { Tab } from "@shared/storage/tab";

export interface TabRemovalResult {
	tabs: Tab[];
	removedIndex: number;
	removedWasActive: boolean;
	/** Newly activated tab when the removed tab was active. */
	newActiveTabId: string | null;
}

/**
 * Return a new tab array after removing `tabId`.
 *
 * When the removed tab was active, the tab at the same index is activated
 * (falling back to the last remaining tab). Inactive removals preserve the
 * existing active flag. Pure and shared by main-process and renderer stores.
 */
export function removeTabFromList(tabs: readonly Tab[], tabId: string): TabRemovalResult {
	const removedIndex = tabs.findIndex((tab) => tab.id === tabId);
	if (removedIndex === -1) {
		return {
			tabs: tabs.map((tab) => ({ ...tab })),
			removedIndex: -1,
			removedWasActive: false,
			newActiveTabId: null,
		};
	}

	const removedWasActive = tabs[removedIndex].active;
	const remaining = tabs
		.filter((tab) => tab.id !== tabId)
		.map((tab) => ({ ...tab, active: removedWasActive ? false : tab.active }));

	if (!removedWasActive || remaining.length === 0) {
		return {
			tabs: remaining,
			removedIndex,
			removedWasActive,
			newActiveTabId: null,
		};
	}

	const newActiveIndex = Math.min(removedIndex, remaining.length - 1);
	remaining[newActiveIndex].active = true;
	return {
		tabs: remaining,
		removedIndex,
		removedWasActive,
		newActiveTabId: remaining[newActiveIndex].id,
	};
}

/** Return a copy where only `activeTabId` is active. */
export function activateOnlyTab(tabs: readonly Tab[], activeTabId: string): Tab[] {
	return tabs.map((tab) => ({ ...tab, active: tab.id === activeTabId }));
}
