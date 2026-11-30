import { describe, expect, it } from "vitest";

import { decideWindowClose, WindowCloseGuard } from "./window-lifecycle";

const base = {
	windowId: 1,
	windowIds: [1],
	mainWindowId: 1,
	isMac: false,
	isQuitting: false,
};

describe("decideWindowClose", () => {
	it("hides the last macOS window unless the app is quitting", () => {
		expect(decideWindowClose({ ...base, isMac: true }).kind).toBe("hide");
		expect(decideWindowClose({ ...base, isMac: true, isQuitting: true })).toMatchObject({
			kind: "close",
			removeTabs: false,
			cleanupPrivateChats: false,
			successorWindowId: null,
		});
	});

	it("closes the last non-mac window and only cleans private chats", () => {
		expect(decideWindowClose(base)).toEqual({
			kind: "close",
			removeTabs: false,
			cleanupPrivateChats: true,
			successorWindowId: null,
		});
	});

	it("removes tab state for non-main windows", () => {
		expect(
			decideWindowClose({
				...base,
				windowId: 2,
				windowIds: [1, 2],
			}),
		).toMatchObject({
			removeTabs: true,
			cleanupPrivateChats: true,
			successorWindowId: null,
		});
	});

	it("transfers main-window identity to a sibling", () => {
		expect(
			decideWindowClose({
				...base,
				windowId: 1,
				windowIds: [1, 2, 3],
				mainWindowId: 1,
			}),
		).toMatchObject({
			removeTabs: true,
			successorWindowId: 2,
		});
	});

	it("does not transfer main when a non-main window closes", () => {
		expect(
			decideWindowClose({
				...base,
				windowId: 3,
				windowIds: [1, 3],
				mainWindowId: 1,
			}).successorWindowId,
		).toBeNull();
	});

	it("skips all cleanup while quitting", () => {
		expect(
			decideWindowClose({
				...base,
				windowIds: [1, 2],
				isQuitting: true,
			}),
		).toMatchObject({
			removeTabs: false,
			cleanupPrivateChats: false,
		});
	});
});

describe("WindowCloseGuard", () => {
	it("accepts the first close and rejects duplicates until end", () => {
		const guard = new WindowCloseGuard();
		expect(guard.begin(1)).toBe(true);
		expect(guard.begin(1)).toBe(false);
		expect(guard.isClosing(1)).toBe(true);

		guard.end(1);
		expect(guard.isClosing(1)).toBe(false);
		expect(guard.begin(1)).toBe(true);
	});

	it("tracks windows independently and clears all", () => {
		const guard = new WindowCloseGuard();
		guard.begin(1);
		guard.begin(2);
		guard.clear();
		expect(guard.isClosing(1)).toBe(false);
		expect(guard.isClosing(2)).toBe(false);
	});
});
