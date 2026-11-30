import { describe, expect, it, vi } from "vitest";

const { globalShortcutMock } = vi.hoisted(() => ({
	globalShortcutMock: {
		register: vi.fn(() => true),
		unregisterAll: vi.fn(),
	},
}));

vi.mock("electron", () => ({
	globalShortcut: globalShortcutMock,
	WebContentsView: class {},
}));

import type { ShortcutBinding } from "@shared/types/shortcut";

import { ShortcutEngine } from "./engine";

type Listener = (...args: never[]) => void;

class FakeWebContents {
	readonly id: number;
	destroyed = false;
	private listeners = new Map<string, Set<Listener>>();

	constructor(id: number) {
		this.id = id;
	}

	on(event: string, listener: Listener): this {
		const set = this.listeners.get(event) ?? new Set();
		set.add(listener);
		this.listeners.set(event, set);
		return this;
	}

	once(event: string, listener: Listener): this {
		const wrapper = ((...args: never[]) => {
			this.off(event, wrapper);
			listener(...args);
		}) as Listener;
		return this.on(event, wrapper);
	}

	off(event: string, listener: Listener): this {
		this.listeners.get(event)?.delete(listener);
		return this;
	}

	removeListener(event: string, listener: Listener): this {
		return this.off(event, listener);
	}

	isDestroyed(): boolean {
		return this.destroyed;
	}

	emit(event: string, ...args: never[]): void {
		for (const listener of [...(this.listeners.get(event) ?? [])]) {
			listener(...args);
		}
	}

	listenerCount(event: string): number {
		return this.listeners.get(event)?.size ?? 0;
	}

	destroy(): void {
		this.destroyed = true;
		this.emit("destroyed");
	}
}

const makeView = (id = 1) => {
	const webContents = new FakeWebContents(id);
	return {
		webContents,
		view: { webContents } as unknown as import("electron").WebContentsView,
	};
};

const binding = (
	action: string,
	keys: string[],
	scope: ShortcutBinding["scope"],
	overrides: Partial<ShortcutBinding> = {},
): ShortcutBinding => ({
	id: action,
	action,
	keys,
	scope,
	order: 1,
	...overrides,
});

const keyDown = (key: string, code: string, control = true): InputEvent => {
	return {
		type: "keyDown",
		key,
		code,
		meta: false,
		control,
		alt: false,
		shift: false,
		preventDefault: vi.fn(),
	} as unknown as InputEvent;
};

describe("ShortcutEngine", () => {
	it("builds window and webview scopes from attached views", () => {
		const engine = new ShortcutEngine();
		const handler = vi.fn();
		engine.init(
			[
				binding("appAction", ["Ctrl", "K"], "app"),
				binding("windowAction", ["Ctrl", "W"], "window"),
				binding("webviewAction", ["Ctrl", "J"], "webview"),
			],
			handler,
		);
		const { view } = makeView();
		engine.attachToView(view, 1, "tab-a");

		engine.handleKeyPressed({
			windowId: 1,
			viewId: "tab-a",
			keys: ["Ctrl", "J"],
			editable: false,
		});
		engine.handleKeyPressed({
			windowId: 1,
			viewId: "tab-a",
			keys: ["Ctrl", "W"],
			editable: false,
		});
		engine.handleKeyPressed({
			windowId: 1,
			viewId: "tab-a",
			keys: ["Ctrl", "K"],
			editable: false,
		});

		expect(handler.mock.calls.map(([action]) => action)).toEqual([
			"webviewAction",
			"windowAction",
			"appAction",
		]);
	});

	it("dispatches before-input keyDown once and ignores keyUp", () => {
		vi.spyOn(Date, "now").mockReturnValue(1000);
		const engine = new ShortcutEngine();
		const handler = vi.fn();
		engine.init([binding("appAction", ["Ctrl", "K"], "app")], handler);
		const { view, webContents } = makeView();
		engine.attachToView(view, 1, "tab-a");

		const emitter = webContents as unknown as {
			emit: (event: string, eventArg: unknown, inputArg: unknown) => void;
		};
		const event = { preventDefault: vi.fn() };
		const input = keyDown("k", "KeyK");

		emitter.emit("before-input-event", event, input);
		emitter.emit("before-input-event", event, input);

		expect(handler).toHaveBeenCalledTimes(1);
		expect(handler).toHaveBeenCalledWith("appAction", { windowId: 1, viewId: "tab-a" });
		expect(event.preventDefault).toHaveBeenCalled();

		emitter.emit("before-input-event", event, { ...input, type: "keyUp" });
		expect(handler).toHaveBeenCalledTimes(1);
		vi.restoreAllMocks();
	});

	it("removes listeners on detach, rebind and webContents destruction", () => {
		const engine = new ShortcutEngine();
		const handler = vi.fn();
		engine.init([binding("appAction", ["Ctrl", "K"], "app")], handler);
		const { view, webContents } = makeView(10);

		engine.attachToView(view, 1, "tab");
		expect(webContents.listenerCount("before-input-event")).toBe(1);
		expect(webContents.listenerCount("destroyed")).toBe(1);
		expect(engine.getAttachedViewCount()).toBe(1);

		engine.attachToView(view, 2, "tab-rebound");
		expect(webContents.listenerCount("before-input-event")).toBe(1);
		expect(engine.getAttachedViewCount()).toBe(1);

		engine.detachFromView(view);
		expect(webContents.listenerCount("before-input-event")).toBe(0);
		expect(engine.getAttachedViewCount()).toBe(0);

		engine.attachToView(view, 1, "tab");
		webContents.destroy();
		expect(engine.getAttachedViewCount()).toBe(0);
	});

	it("detects same-scope and shadowed conflicts", () => {
		const engine = new ShortcutEngine();
		engine.updateShortcuts([
			binding("a", ["Ctrl", "S"], "app", { id: "a" }),
			binding("b", ["Ctrl", "S"], "app", { id: "b" }),
			binding("w", ["Ctrl", "S"], "window", { id: "w" }),
		]);

		const reasons = engine.getConflicts().map((conflict) => conflict.reason);
		expect(reasons).toContain("same-scope");
		expect(reasons).toContain("shadowed");
	});

	it("reports failed global registration", () => {
		globalShortcutMock.register.mockReturnValue(false);
		const engine = new ShortcutEngine();
		engine.updateShortcuts([binding("globalAction", ["Ctrl", "G"], "global")]);

		expect(globalShortcutMock.unregisterAll).toHaveBeenCalled();
		expect(engine.getConflicts().some((conflict) => conflict.reason === "global-failed")).toBe(
			true,
		);
	});

	it("isolates synchronous and asynchronous handler failures", async () => {
		const engine = new ShortcutEngine();
		const throwing = vi.fn(() => {
			throw new Error("sync boom");
		});
		engine.init([binding("appAction", ["Ctrl", "K"], "app")], throwing);

		expect(() =>
			engine.handleKeyPressed({
				windowId: 1,
				keys: ["Ctrl", "K"],
				editable: false,
			}),
		).not.toThrow();

		const rejecting = vi.fn(async () => {
			throw new Error("async boom");
		});
		engine.init([binding("appAction", ["Ctrl", "K"], "app")], rejecting);
		engine.handleKeyPressed({ windowId: 1, keys: ["Ctrl", "K"], editable: false });
		await Promise.resolve();
		await Promise.resolve();
	});

	it("dispose unregisters globals and detaches views", () => {
		const engine = new ShortcutEngine();
		engine.init([binding("globalAction", ["Ctrl", "G"], "global")], vi.fn());
		const { view, webContents } = makeView(99);
		engine.attachToView(view, 1, "tab");

		engine.dispose();

		expect(globalShortcutMock.unregisterAll).toHaveBeenCalled();
		expect(engine.getAttachedViewCount()).toBe(0);
		expect(webContents.listenerCount("before-input-event")).toBe(0);
	});
});
