import type { IpcMainInvokeEvent } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { ipcMainMock, webContentsState, engineMocks } = vi.hoisted(() => {
	const engineMocks = {
		init: vi.fn(),
		updateShortcuts: vi.fn(),
		getConflicts: vi.fn(() => []),
		getSyncInfo: vi.fn(() => ({ shortcuts: [], appliedAt: 0, conflicts: [] })),
		handleKeyPressed: vi.fn(),
		dispose: vi.fn(),
	};
	return {
		ipcMainMock: { on: vi.fn(), removeListener: vi.fn() },
		webContentsState: {
			all: [] as Array<{
				id: number;
				isDestroyed: () => boolean;
				send: ReturnType<typeof vi.fn>;
			}>,
		},
		engineMocks,
	};
});

vi.mock("electron", () => ({
	ipcMain: ipcMainMock,
	webContents: { getAllWebContents: () => webContentsState.all },
}));

vi.mock("./engine", () => ({
	ShortcutEngine: class {
		init = engineMocks.init;
		updateShortcuts = engineMocks.updateShortcuts;
		getConflicts = engineMocks.getConflicts;
		getSyncInfo = engineMocks.getSyncInfo;
		handleKeyPressed = engineMocks.handleKeyPressed;
		dispose = engineMocks.dispose;
	},
}));

vi.mock("./actions-handler", () => ({
	shortcutActionsHandler: { handle: vi.fn(async () => {}) },
}));

import { ShortcutService } from "./index";

const makeWebContents = (id: number) => ({
	id,
	isDestroyed: () => false,
	send: vi.fn(),
});

const event = { sender: { id: 1 } } as unknown as IpcMainInvokeEvent;

beforeEach(() => {
	vi.clearAllMocks();
	webContentsState.all = [];
});

describe("ShortcutService", () => {
	it("registers the renderer key listener only once", async () => {
		const service = new ShortcutService();
		await service.init(event, []);
		await service.init(event, []);

		expect(ipcMainMock.on).toHaveBeenCalledTimes(1);
		expect(engineMocks.init).toHaveBeenCalledTimes(2);

		const listener = ipcMainMock.on.mock.calls[0][1] as (
			event: unknown,
			payload: unknown,
		) => void;
		listener({}, { windowId: 1, keys: ["Ctrl", "K"], editable: false });
		expect(engineMocks.handleKeyPressed).toHaveBeenCalled();
	});

	it("broadcasts updates to peers but not the sender", async () => {
		const service = new ShortcutService();
		const sender = makeWebContents(1);
		const peer = makeWebContents(2);
		webContentsState.all = [sender, peer];

		await service.updateShortcuts(event, []);

		expect(engineMocks.updateShortcuts).toHaveBeenCalledWith([]);
		expect(sender.send).not.toHaveBeenCalled();
		expect(peer.send).toHaveBeenCalledWith("shortcut:sync", expect.any(Object));
	});

	it("disposes the IPC listener and engine", async () => {
		const service = new ShortcutService();
		await service.init(event, []);
		const listener = ipcMainMock.on.mock.calls[0][1];

		service.dispose();

		expect(ipcMainMock.removeListener).toHaveBeenCalledWith("shortcut:key-pressed", listener);
		expect(engineMocks.dispose).toHaveBeenCalled();
	});

	it("delegates conflict and sync queries", async () => {
		const service = new ShortcutService();
		await expect(service.getConflicts(event)).resolves.toEqual([]);
		await expect(service.getSyncInfo(event)).resolves.toEqual({
			shortcuts: [],
			appliedAt: 0,
			conflicts: [],
		});
	});
});
