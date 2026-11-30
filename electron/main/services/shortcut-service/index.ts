import type {
	ShortcutBinding,
	ShortcutConflict,
	ShortcutKeyPressEvent,
	ShortcutSyncEvent,
} from "@shared/types/shortcut";
import type { IpcMainInvokeEvent } from "electron";
import { ipcMain, webContents } from "electron";
import { shortcutActionsHandler } from "./actions-handler";
import { ShortcutEngine } from "./engine";

export class ShortcutService {
	private engine: ShortcutEngine;
	private keyPressedListener:
		| ((event: Electron.IpcMainEvent, keyEvent: ShortcutKeyPressEvent) => void)
		| null = null;

	constructor() {
		this.engine = new ShortcutEngine();
	}

	async init(_event: IpcMainInvokeEvent, shortcuts: ShortcutBinding[]): Promise<void> {
		this.engine.init(shortcuts, async (action, ctx) => {
			await shortcutActionsHandler.handle(action, ctx);
		});

		// Setup key-pressed listener only once
		if (!this.keyPressedListener) {
			this.setupKeyPressedListener();
		}

		const allWebContents = webContents.getAllWebContents();
		allWebContents.forEach((wc) => {
			if (!wc.isDestroyed()) {
				wc.send("shortcut:sync", this.engine.getSyncInfo());
			}
		});
	}

	private setupKeyPressedListener(): void {
		const listener = (_event: Electron.IpcMainEvent, keyEvent: ShortcutKeyPressEvent) => {
			// Handle key press from renderer (especially for webview scope)
			this.engine.handleKeyPressed(keyEvent);
		};
		this.keyPressedListener = listener;
		ipcMain.on("shortcut:key-pressed", listener);
	}

	async updateShortcuts(event: IpcMainInvokeEvent, shortcuts: ShortcutBinding[]): Promise<void> {
		this.engine.updateShortcuts(shortcuts);

		const allWebContents = webContents.getAllWebContents();
		allWebContents.forEach((wc) => {
			if (wc.id !== event.sender.id && !wc.isDestroyed()) {
				wc.send("shortcut:sync", this.engine.getSyncInfo());
			}
		});
	}

	async getConflicts(_event: IpcMainInvokeEvent): Promise<ShortcutConflict[]> {
		return this.engine.getConflicts();
	}

	async getSyncInfo(_event: IpcMainInvokeEvent): Promise<ShortcutSyncEvent> {
		return this.engine.getSyncInfo();
	}

	getEngine(): ShortcutEngine {
		return this.engine;
	}

	/** Remove IPC listeners and OS-level registrations (app quit/tests). */
	dispose(): void {
		if (this.keyPressedListener) {
			ipcMain.removeListener("shortcut:key-pressed", this.keyPressedListener);
			this.keyPressedListener = null;
		}
		this.engine.dispose();
	}
}

export const shortcutService = new ShortcutService();
