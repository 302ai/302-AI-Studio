import type {
	InputEventLike,
	ShortcutBinding,
	ShortcutConflict,
	ShortcutContext,
	ShortcutKeyPressEvent,
	ShortcutScope,
} from "@shared/types/shortcut";
import { keysToAccelerator, keysToString, normalizeKeys } from "@shared/utils/shortcut-utils";
import { createLogger } from "@shared/logger";

const logger = createLogger("services");
import { globalShortcut, WebContentsView } from "electron";

type ShortcutHandler = (action: string, ctx: ShortcutContext) => void | Promise<void>;

interface ShortcutMatch {
	binding: ShortcutBinding;
	scope: ShortcutScope;
}

interface ViewContext {
	windowId: number;
	viewId: string;
	webContents: Electron.WebContents;
	beforeInputListener: (event: Electron.Event, input: Electron.Input) => void;
	destroyedListener: () => void;
}

/** Priority used for conflict/shadow reporting and lookup. */
const SCOPE_PRIORITY: ShortcutScope[] = ["webview", "window", "app", "global"];

const scopePriority = (scope: ShortcutScope): number => {
	const index = SCOPE_PRIORITY.indexOf(scope);
	return index === -1 ? SCOPE_PRIORITY.length : index;
};

export class ShortcutEngine {
	private shortcuts: ShortcutBinding[] = [];
	private handler: ShortcutHandler | null = null;
	private conflicts: ShortcutConflict[] = [];
	private lastSync: number = 0;

	private globalIndex = new Map<string, ShortcutBinding>();
	private appIndex = new Map<string, ShortcutBinding>();
	private windowIndex = new Map<number, Map<string, ShortcutBinding>>();
	private webviewIndex = new Map<string, Map<string, ShortcutBinding>>();

	// Track attached views/listeners so a view destroy or rebind cannot leak
	// before-input-event handlers.
	private viewContexts = new Map<number, ViewContext>();

	// Deduplication: track last handled shortcut to prevent duplicate triggers
	private lastHandledKey: string | null = null;
	private lastHandledTime: number = 0;
	private readonly DEBOUNCE_MS = 50;

	constructor() {}

	init(shortcuts: ShortcutBinding[], handler: ShortcutHandler): void {
		this.handler = handler;
		this.updateShortcuts(shortcuts);
	}

	updateShortcuts(shortcuts: ShortcutBinding[]): void {
		this.shortcuts = shortcuts;
		this.lastSync = Date.now();

		this.rebuildIndexes();
		this.detectConflicts();
		this.registerGlobalShortcuts();
	}

	attachToView(view: WebContentsView, windowId: number, viewId: string): void {
		const webContents = view.webContents;
		if (webContents.isDestroyed()) return;

		const webContentsId = webContents.id;

		// Remove existing listener/context if any (view reuse/rebind).
		this.detachByWebContentsId(webContentsId);

		const listener = (electronEvent: Electron.Event, input: Electron.Input) => {
			this.handleBeforeInput(electronEvent, input, windowId, viewId);
		};
		const destroyedListener = () => {
			this.detachByWebContentsId(webContentsId);
		};

		webContents.on("before-input-event", listener);
		webContents.once("destroyed", destroyedListener);
		this.viewContexts.set(webContentsId, {
			windowId,
			viewId,
			webContents,
			beforeInputListener: listener,
			destroyedListener,
		});
		this.rebuildIndexes();
	}

	detachFromView(view: WebContentsView): void {
		this.detachByWebContentsId(view.webContents.id);
	}

	detachAll(): void {
		for (const webContentsId of [...this.viewContexts.keys()]) {
			this.detachByWebContentsId(webContentsId);
		}
	}

	private detachByWebContentsId(webContentsId: number): void {
		const context = this.viewContexts.get(webContentsId);
		if (!context) return;
		this.viewContexts.delete(webContentsId);

		try {
			if (!context.webContents.isDestroyed()) {
				context.webContents.removeListener("destroyed", context.destroyedListener);
				context.webContents.removeListener(
					"before-input-event",
					context.beforeInputListener,
				);
			}
		} catch (error) {
			logger.warn(`[ShortcutEngine] Failed to detach view ${webContentsId}:`, error);
		}

		this.rebuildIndexes();
	}

	getConflicts(): ShortcutConflict[] {
		return this.conflicts.map((conflict) => ({
			...conflict,
			bindings: [...conflict.bindings],
		}));
	}

	getSyncInfo() {
		return {
			shortcuts: this.shortcuts.map((shortcut) => ({
				...shortcut,
				keys: [...shortcut.keys],
			})),
			appliedAt: this.lastSync,
			conflicts: this.getConflicts(),
		};
	}

	getAttachedViewCount(): number {
		return this.viewContexts.size;
	}

	handleKeyPressed(keyEvent: ShortcutKeyPressEvent): void {
		const key = keysToString(keyEvent.keys);
		const windowId = keyEvent.windowId;
		logger.info(
			`[ShortcutEngine] Key Pressed: "${key}" (Window: ${windowId}, View: ${keyEvent.viewId || "N/A"})`,
		);
		const viewId = keyEvent.viewId || "";

		const match = this.findMatch(key, windowId, viewId);
		logger.info(
			`[ShortcutEngine] Find Match Result for "${key}":`,
			match ? `Action=${match.binding.action}` : "None",
		);
		if (!match) return;

		if (match.binding.requiresNonEditable && keyEvent.editable) {
			return;
		}

		this.dispatch(match.binding.action, { windowId, viewId });
	}

	private rebuildIndexes(): void {
		this.globalIndex.clear();
		this.appIndex.clear();
		this.windowIndex.clear();
		this.webviewIndex.clear();

		for (const shortcut of this.shortcuts) {
			const key = keysToString(shortcut.keys);

			switch (shortcut.scope) {
				case "global":
					this.globalIndex.set(key, shortcut);
					break;
				case "app":
					this.appIndex.set(key, shortcut);
					break;
				case "window":
					for (const context of this.viewContexts.values()) {
						const map = this.windowIndex.get(context.windowId) ?? new Map();
						map.set(key, shortcut);
						this.windowIndex.set(context.windowId, map);
					}
					break;
				case "webview":
					for (const context of this.viewContexts.values()) {
						const map = this.webviewIndex.get(context.viewId) ?? new Map();
						map.set(key, shortcut);
						this.webviewIndex.set(context.viewId, map);
					}
					break;
			}
		}
	}

	detectConflicts(): void {
		const conflicts: ShortcutConflict[] = [];
		const keyMap = new Map<string, ShortcutBinding[]>();

		for (const shortcut of this.shortcuts) {
			const key = keysToString(shortcut.keys);
			const bindings = keyMap.get(key) ?? [];
			bindings.push(shortcut);
			keyMap.set(key, bindings);
		}

		for (const [key, bindings] of keyMap) {
			const byScope = new Map<ShortcutScope, ShortcutBinding[]>();
			for (const binding of bindings) {
				const list = byScope.get(binding.scope) ?? [];
				list.push(binding);
				byScope.set(binding.scope, list);
			}

			for (const [scope, scopedBindings] of byScope) {
				if (scopedBindings.length > 1) {
					conflicts.push({
						key,
						bindings: [...scopedBindings],
						scope,
						reason: "same-scope",
					});
				}
			}

			if (byScope.size > 1) {
				const ordered = [...bindings].sort(
					(a, b) => scopePriority(a.scope) - scopePriority(b.scope),
				);
				const dominant = ordered[0];
				for (const shadowed of ordered.slice(1)) {
					conflicts.push({
						key,
						bindings: [dominant, shadowed],
						scope: shadowed.scope,
						reason: "shadowed",
					});
				}
			}
		}

		this.conflicts = conflicts;
	}

	private registerGlobalShortcuts(): void {
		globalShortcut.unregisterAll();

		for (const [key, binding] of this.globalIndex) {
			try {
				const accelerator = keysToAccelerator(binding.keys);
				const success = globalShortcut.register(accelerator, () => {
					this.dispatch(binding.action, { windowId: -1 });
				});

				if (!success) {
					logger.warn(`Failed to register global shortcut: ${key}`);
					this.conflicts.push({
						key,
						bindings: [binding],
						scope: "global",
						reason: "global-failed",
					});
				}
			} catch (error) {
				logger.error(`Error registering global shortcut ${key}:`, error);
			}
		}
	}

	private handleBeforeInput(
		electronEvent: Electron.Event,
		input: Electron.Input,
		windowId: number,
		viewId: string,
	): void {
		// `before-input-event` fires for keyDown, keyUp and char. Only a
		// keyDown should trigger an action, otherwise every shortcut fires
		// twice on some platforms.
		if (input.type !== "keyDown") return;

		const keys = normalizeKeys(input as InputEventLike);
		const key = keysToString(keys);

		// Ignore empty keys or modifier-only keys (key releases)
		if (!key || keys.length === 0) {
			return;
		}

		const match = this.findMatch(key, windowId, viewId);

		if (match) {
			// Debounce duplicate events for the same window/view/key. The
			// viewId is part of the identity so switching views quickly cannot
			// swallow a legitimate shortcut in the new view.
			const now = Date.now();
			const keyIdentifier = `${windowId}:${viewId}:${key}`;
			const timeSinceLastHandle = now - this.lastHandledTime;

			if (this.lastHandledKey === keyIdentifier && timeSinceLastHandle < this.DEBOUNCE_MS) {
				electronEvent.preventDefault();
				return;
			}

			this.lastHandledKey = keyIdentifier;
			this.lastHandledTime = now;

			electronEvent.preventDefault();
			this.dispatch(match.binding.action, { windowId, viewId });
		}
	}

	private findMatch(key: string, windowId: number, viewId: string): ShortcutMatch | null {
		const webviewMap = this.webviewIndex.get(viewId);
		if (webviewMap?.has(key)) {
			return { binding: webviewMap.get(key)!, scope: "webview" };
		}

		const windowMap = this.windowIndex.get(windowId);
		if (windowMap?.has(key)) {
			return { binding: windowMap.get(key)!, scope: "window" };
		}

		if (this.appIndex.has(key)) {
			return { binding: this.appIndex.get(key)!, scope: "app" };
		}

		return null;
	}

	private dispatch(action: string, ctx: ShortcutContext): void {
		if (!this.handler) return;
		try {
			const result = this.handler(action, ctx);
			if (result && typeof result.then === "function") {
				void result.catch((error) => {
					logger.error(`[ShortcutEngine] Handler failed for ${action}:`, error);
				});
			}
		} catch (error) {
			// A broken action must not take down the input event listener.
			logger.error(`[ShortcutEngine] Handler threw for ${action}:`, error);
		}
	}

	dispose(): void {
		this.detachAll();
		globalShortcut.unregisterAll();
		this.handler = null;
		this.shortcuts = [];
		this.conflicts = [];
		this.globalIndex.clear();
		this.appIndex.clear();
		this.windowIndex.clear();
		this.webviewIndex.clear();
	}
}
