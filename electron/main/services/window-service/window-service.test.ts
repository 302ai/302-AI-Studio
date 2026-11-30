import type { IpcMainInvokeEvent } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	fromIdMock,
	fromWebContentsMock,
	focusedWindowMock,
	getAllWindowsMock,
	emitterMock,
	tabStorageMock,
	tabServiceMock,
	threadStorageMock,
	generalSettingsMock,
} = vi.hoisted(() => ({
	fromIdMock: vi.fn(),
	fromWebContentsMock: vi.fn(),
	focusedWindowMock: vi.fn(() => null),
	getAllWindowsMock: vi.fn(() => []),
	emitterMock: { on: vi.fn() },
	tabStorageMock: {
		getItemInternal: vi.fn(async (_key: string): Promise<unknown> => null),
		setItemInternal: vi.fn(async () => {}),
		getAllWindowsTabs: vi.fn(async (): Promise<unknown> => null),
		initWindowMapping: vi.fn(async () => {}),
		removeWindowState: vi.fn(async () => {}),
	},
	tabServiceMock: {
		getTabById: vi.fn(),
		focusTabInWindow: vi.fn(async () => {}),
		createTabForUrl: vi.fn(async () => ({ tabId: "new" })),
		createTabForExistingThread: vi.fn(async () => ({ tabId: "new" })),
		removeWindowTabs: vi.fn(async () => {}),
		cleanupPrivateChatData: vi.fn(async () => {}),
		handleWindowResize: vi.fn(),
	},
	threadStorageMock: { getThread: vi.fn(async () => null) },
	generalSettingsMock: { getLanguage: vi.fn(async () => "en") },
}));

vi.mock("electron", () => ({
	BrowserWindow: {
		fromId: fromIdMock,
		fromWebContents: fromWebContentsMock,
		getFocusedWindow: focusedWindowMock,
		getAllWindows: getAllWindowsMock,
	},
	WebContentsView: class {},
	nativeTheme: { shouldUseDarkColors: false },
	screen: {
		getDisplayNearestPoint: vi.fn(() => ({
			workArea: { x: 0, y: 0, width: 1000, height: 800 },
		})),
	},
}));

vi.mock("electron-window-state", () => ({
	default: () => ({ x: 0, y: 0, width: 800, height: 600, manage: vi.fn() }),
}));

vi.mock("../../constants", () => ({
	CONFIG: { TITLE_BAR_OVERLAY: { DARK: { height: 30 }, LIGHT: { height: 30 } } },
	isMac: false,
	PLATFORM: { IS_MAC: false, IS_LINUX: false },
	SHELL_WINDOW_FULLSCREEN_CHANGED: "fullscreen-changed",
	WINDOW_SIZE: { MIN_WIDTH: 800, MIN_HEIGHT: 600 },
}));

vi.mock("../../factories/web-contents-factory", () => ({ WebContentsFactory: {} }));
vi.mock("../../mixins/web-contents-mixins", () => ({
	withDevToolsShortcuts: vi.fn(),
	withExternalLinkHandler: vi.fn(),
	withLoadHandlers: vi.fn(),
}));
vi.mock("../broadcast-service", () => ({ emitter: emitterMock }));
vi.mock("../ghost-window-service", () => ({
	ghostWindowService: { getCurrentInsertTargetSync: vi.fn(() => null) },
}));
vi.mock("../shortcut-service", () => ({
	shortcutService: { getEngine: () => ({ attachToView: vi.fn() }) },
}));
vi.mock("../storage-service/general-settings-storage", () => ({
	generalSettingsStorage: generalSettingsMock,
}));
vi.mock("../storage-service/tab-storage", () => ({ tabStorage: tabStorageMock }));
vi.mock("../storage-service/thread-storage", () => ({
	threadStorage: threadStorageMock,
}));
vi.mock("../tab-service", () => ({ tabService: tabServiceMock }));

import { WindowService } from "./index";

const event = {} as IpcMainInvokeEvent;

interface WindowInternals {
	windows: Array<{ id: number; isDestroyed: () => boolean }>;
	mainWindowId: number | null;
}

const internals = (service: WindowService): WindowInternals =>
	service as unknown as WindowInternals;

const fakeWindow = (id: number, destroyed = false) => ({
	id,
	isDestroyed: () => destroyed,
	isMinimized: () => false,
	isVisible: () => true,
	focus: vi.fn(),
	show: vi.fn(),
	restore: vi.fn(),
	getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
});

beforeEach(() => {
	vi.clearAllMocks();
});

describe("WindowService window references", () => {
	it("filters destroyed windows from public accessors", () => {
		const service = new WindowService();
		const api = internals(service);
		api.windows = [fakeWindow(1), fakeWindow(2, true)];
		api.mainWindowId = 2;

		expect(service.getOrderedWindows().map((window) => window.id)).toEqual([1]);
		expect(service.hasAnyWindows()).toBe(true);
		expect(service.getMainWindow()).toBeNull();
	});

	it("reports no windows when all are destroyed", () => {
		const service = new WindowService();
		internals(service).windows = [fakeWindow(1, true)];
		expect(service.hasAnyWindows()).toBe(false);
	});

	it("ignores invalid and destroyed window ids in focusWindow", async () => {
		const service = new WindowService();
		fromIdMock.mockReturnValue(null);

		await expect(service.focusWindow(event, "not-a-number")).resolves.toBeUndefined();
		await expect(service.focusWindow(event, "42")).resolves.toBeUndefined();

		fromIdMock.mockReturnValue(fakeWindow(42, true));
		await expect(service.focusWindow(event, "42")).resolves.toBeUndefined();
		expect(tabServiceMock.focusTabInWindow).not.toHaveBeenCalled();
	});

	it("focuses an existing tab and updates active state", async () => {
		const service = new WindowService();
		const window = fakeWindow(7);
		fromIdMock.mockReturnValue(window);
		tabServiceMock.getTabById.mockReturnValue({ id: "t1" });
		tabStorageMock.getItemInternal.mockResolvedValue({
			"7": {
				tabs: [
					{ id: "t1", active: false },
					{ id: "t2", active: true },
				],
			},
		});

		await service.focusWindow(event, "7", "t1");

		expect(tabServiceMock.focusTabInWindow).toHaveBeenCalledWith(window, "t1");
		expect(tabStorageMock.setItemInternal).toHaveBeenCalledWith("tab-bar-state", {
			"7": {
				tabs: [
					{ id: "t1", active: true },
					{ id: "t2", active: false },
				],
			},
		});
	});

	it("ignores stale tabs in destroyed windows when navigating by URL", async () => {
		const service = new WindowService();
		tabStorageMock.getItemInternal.mockResolvedValue({
			"99": { tabs: [{ id: "stale", href: "https://example.test", type: "aiApplications" }] },
		});
		fromIdMock.mockReturnValue(fakeWindow(99, true));
		focusedWindowMock.mockReturnValue(null);
		internals(service).mainWindowId = null;

		const result = await service.handleNavigateToUrl(
			event,
			"Title",
			"aiApplications",
			"https://example.test",
		);

		expect(result).toEqual({
			success: false,
			windowId: null,
			tabId: null,
			action: "failed",
		});
	});

	it("tolerates malformed tab storage entries", async () => {
		const service = new WindowService();
		const window = fakeWindow(3);
		internals(service).windows = [window];
		internals(service).mainWindowId = 3;
		tabStorageMock.getItemInternal.mockResolvedValue({ "3": { tabs: null } });
		tabServiceMock.createTabForUrl.mockResolvedValue({ tabId: "created" });

		const result = await service.handleNavigateToUrl(
			event,
			"Title",
			"aiApplications",
			"https://example.test",
		);

		expect(result.action).toBe("created");
		expect(tabServiceMock.createTabForUrl).toHaveBeenCalled();
	});
});
