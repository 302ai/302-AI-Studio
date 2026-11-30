import { beforeEach, describe, expect, it, vi } from "vitest";

const { tabServiceMock, windowServiceMock, aiApplicationMock } = vi.hoisted(() => ({
	tabServiceMock: {
		getWindowTabs: vi.fn(),
		getActiveTabId: vi.fn(),
		getTabById: vi.fn(),
		getTabView: vi.fn(),
		getShellView: vi.fn(),
	},
	windowServiceMock: { openSettingsWindow: vi.fn(async () => {}) },
	aiApplicationMock: { handleAiApplicationReload: vi.fn(async () => {}) },
}));

vi.mock("electron", () => ({
	BrowserWindow: { fromId: vi.fn(() => ({ id: 1, isDestroyed: () => false })) },
}));

vi.mock("../tab-service", () => ({ tabService: tabServiceMock }));
vi.mock("../window-service", () => ({ windowService: windowServiceMock }));
vi.mock("../ai-application-service", () => ({ aiApplicationService: aiApplicationMock }));

import { ShortcutActionsHandler } from "./actions-handler";

const handler = new ShortcutActionsHandler();

beforeEach(() => {
	vi.clearAllMocks();
	tabServiceMock.getWindowTabs.mockReturnValue(new Map());
});

describe("ShortcutActionsHandler", () => {
	it("does not throw for unknown actions", async () => {
		await expect(handler.handle("doesNotExist", { windowId: 1 })).resolves.toBeUndefined();
	});

	it("isolates failures from view lookups", async () => {
		tabServiceMock.getActiveTabId.mockImplementation(() => {
			throw new Error("service exploded");
		});

		await expect(handler.handle("search", { windowId: 1 })).resolves.toBeUndefined();
	});

	it("ignores tab actions when only one tab exists", async () => {
		tabServiceMock.getWindowTabs.mockReturnValue(new Map([["t1", {}]]));

		await handler.handle("nextTab", { windowId: 1 });

		expect(tabServiceMock.getShellView).not.toHaveBeenCalled();
	});

	it("forwards message actions to the active chat view", async () => {
		const send = vi.fn();
		tabServiceMock.getActiveTabId.mockReturnValue("t1");
		tabServiceMock.getTabById.mockReturnValue({ type: "chat" });
		tabServiceMock.getTabView.mockReturnValue({
			webContents: { isDestroyed: () => false, send },
		});

		await handler.handle("sendMessage", { windowId: 1 });

		expect(send).toHaveBeenCalledWith(
			"shortcut:action",
			expect.objectContaining({ action: "sendMessage" }),
		);
	});

	it("routes shell-level actions to the shell view", async () => {
		const send = vi.fn();
		tabServiceMock.getWindowTabs.mockReturnValue(
			new Map([
				["t1", {}],
				["t2", {}],
			]),
		);
		tabServiceMock.getShellView.mockReturnValue({
			webContents: { isDestroyed: () => false, send },
		});

		await handler.handle("nextTab", { windowId: 1 });

		expect(send).toHaveBeenCalledWith(
			"shortcut:action",
			expect.objectContaining({ action: "nextTab" }),
		);
	});

	it("opens settings through WindowService", async () => {
		await handler.handle("openSettings", { windowId: 1 });
		expect(windowServiceMock.openSettingsWindow).toHaveBeenCalled();
	});

	it("falls back to reloading an AI application when no chat view exists", async () => {
		tabServiceMock.getActiveTabId.mockReturnValue(undefined);

		await handler.handle("regenerateResponse", { windowId: 7 });

		expect(aiApplicationMock.handleAiApplicationReload).toHaveBeenCalledWith(7);
	});
});
