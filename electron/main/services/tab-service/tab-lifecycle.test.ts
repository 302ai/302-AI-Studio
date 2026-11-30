import { describe, expect, it, vi } from "vitest";

import { TabLifecycleMachine, type TabLifecycleScheduler } from "./tab-lifecycle";
import { TabLifecycleOrchestrator, type TabLifecyclePorts } from "./tab-lifecycle-orchestrator";

interface FakeTimerTask {
	id: number;
	dueAt: number;
	callback: () => void;
	cleared: boolean;
}

class FakeScheduler implements TabLifecycleScheduler {
	private nextId = 1;
	private currentTime = 0;
	readonly tasks: FakeTimerTask[] = [];

	setTimeout(callback: () => void, delayMs: number): unknown {
		const task: FakeTimerTask = {
			id: this.nextId++,
			dueAt: this.currentTime + delayMs,
			callback,
			cleared: false,
		};
		this.tasks.push(task);
		return task.id;
	}

	clearTimeout(handle: unknown): void {
		const task = this.tasks.find((candidate) => candidate.id === handle);
		if (task) task.cleared = true;
	}

	advance(ms: number): void {
		this.currentTime += ms;
		const due = this.tasks
			.filter((task) => !task.cleared && task.dueAt <= this.currentTime)
			.sort((a, b) => a.dueAt - b.dueAt);
		for (const task of due) {
			task.cleared = true;
			task.callback();
		}
	}

	activeCount(): number {
		return this.tasks.filter((task) => !task.cleared).length;
	}
}

const flushPromises = async () => {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
};

type PortMocks = {
	[K in keyof TabLifecyclePorts]: ReturnType<typeof vi.fn>;
};

const createPorts = (): PortMocks => ({
	getTabWindowId: vi.fn(() => 1),
	isThreadBusy: vi.fn(() => false),
	isViewAlive: vi.fn(() => true),
	detachView: vi.fn(),
	closeView: vi.fn(),
	cleanupWithoutView: vi.fn(async () => {}),
	cleanupAfterDestroy: vi.fn(async () => {}),
	onSleepingViewDestroyed: vi.fn(),
	migrateView: vi.fn(async () => {}),
	persistResurrectedTab: vi.fn(async () => {}),
	focusTab: vi.fn(async () => {}),
});

const createOrchestrator = (ports: PortMocks, scheduler: FakeScheduler) =>
	new TabLifecycleOrchestrator(ports as unknown as TabLifecyclePorts, {
		scheduler,
		pendingDestroyDelayMs: 5000,
	});

describe("TabLifecycleMachine", () => {
	it("starts new tabs in background and tracks active state per window", () => {
		const machine = new TabLifecycleMachine();
		expect(machine.register("a", { windowId: 1 })).toBe(true);
		expect(machine.register("b", { windowId: 1 })).toBe(true);

		expect(machine.activate(1, "a")).toBe(true);
		expect(machine.getActiveTabId(1)).toBe("a");

		expect(machine.activate(1, "b")).toBe(true);
		expect(machine.getState("a")).toBe("background");
		expect(machine.getActiveTabId(1)).toBe("b");
	});

	it("refuses to activate or sleep inconsistent states", () => {
		const machine = new TabLifecycleMachine();
		machine.register("a", { windowId: 1, isSleeping: true });

		expect(machine.getState("a")).toBe("sleeping");
		expect(machine.activate(1, "a")).toBe(false);
		expect(machine.sleep("a")).toBe(false);
		expect(machine.wake("a", 1)).toBe(true);
		expect(machine.activate(1, "a")).toBe(true);
		expect(machine.sleep("a")).toBe(false);
		machine.deactivate("a");
		expect(machine.sleep("a")).toBe(true);
	});

	it("reschedules pending destruction and only fires the latest timer", () => {
		const scheduler = new FakeScheduler();
		const machine = new TabLifecycleMachine(scheduler);
		const onDestroy = vi.fn();
		machine.register("a", { windowId: 1 });

		machine.schedulePendingDestroy("a", onDestroy, 5000);
		scheduler.advance(3000);
		machine.reschedulePendingDestroy("a", onDestroy, 5000);

		scheduler.advance(4999);
		expect(onDestroy).not.toHaveBeenCalled();
		expect(machine.getState("a")).toBe("pending-destroy");

		scheduler.advance(1);
		expect(onDestroy).toHaveBeenCalledTimes(1);
		expect(machine.getState("a")).toBe("destroyed");
	});

	it("cancels destruction on resurrection and ignores stale callbacks", () => {
		const scheduler = new FakeScheduler();
		const machine = new TabLifecycleMachine(scheduler);
		const onDestroy = vi.fn();
		machine.register("a", { windowId: 1 });
		machine.activate(1, "a");
		machine.schedulePendingDestroy("a", onDestroy, 5000);

		const pendingTask = scheduler.tasks[0];
		expect(machine.cancelPendingDestroy("a")).toBe("active");
		expect(machine.getState("a")).toBe("active");

		// Even if a queued timer callback escapes the cleared handle, the
		// generation token must prevent it from destroying the tab.
		pendingTask.callback();
		expect(onDestroy).not.toHaveBeenCalled();
		expect(machine.getState("a")).toBe("active");
	});

	it("makes beginDestroy idempotent and removes records only on complete", () => {
		const machine = new TabLifecycleMachine();
		machine.register("a", { windowId: 1 });

		expect(machine.beginDestroy("a")).toBe(true);
		expect(machine.beginDestroy("a")).toBe(false);
		expect(machine.getState("a")).toBe("destroyed");
		expect(machine.get("a")).toBeDefined();

		expect(machine.completeDestroy("a")?.tabId).toBe("a");
		expect(machine.get("a")).toBeUndefined();
	});

	it("keeps sleeping state when a destroyed record is revived", () => {
		const machine = new TabLifecycleMachine();
		machine.register("a", { windowId: 1 });
		machine.beginDestroy("a");

		expect(machine.register("a", { windowId: 2, reviveDestroyed: false })).toBe(false);
		expect(
			machine.register("a", { windowId: 2, reviveDestroyed: true, isSleeping: true }),
		).toBe(true);
		expect(machine.getState("a")).toBe("sleeping");
	});

	it("migrates active tabs across windows", () => {
		const machine = new TabLifecycleMachine();
		machine.register("a", { windowId: 1 });
		machine.register("b", { windowId: 2 });
		machine.activate(1, "a");
		machine.activate(2, "b");

		expect(machine.migrate("a", 2)).toBe(true);
		expect(machine.get("a")?.windowId).toBe(2);
		expect(machine.getActiveTabId(2)).toBe("a");
		expect(machine.getState("a")).toBe("active");
		expect(machine.getState("b")).toBe("background");
	});
});

describe("TabLifecycleOrchestrator", () => {
	it("defers busy tabs and force-destroys them after the grace period", async () => {
		const scheduler = new FakeScheduler();
		const ports = createPorts();
		const orchestrator = createOrchestrator(ports, scheduler);
		ports.isThreadBusy.mockReturnValue(true);
		orchestrator.register("a", { windowId: 1, threadId: "thread-1" });

		await expect(orchestrator.closeTab("a")).resolves.toBe("pending-destroy");
		expect(ports.detachView).toHaveBeenCalledWith("a");
		expect(ports.closeView).not.toHaveBeenCalled();

		ports.isThreadBusy.mockReturnValue(false);
		scheduler.advance(5000);
		await flushPromises();

		expect(ports.closeView).toHaveBeenCalledWith("a", false);
	});

	it("resurrects a pending tab before its timer fires", async () => {
		const scheduler = new FakeScheduler();
		const ports = createPorts();
		const orchestrator = createOrchestrator(ports, scheduler);
		ports.isThreadBusy.mockReturnValue(true);
		orchestrator.register("a", { windowId: 1, threadId: "thread-1" });

		await orchestrator.closeTab("a");
		const restored = await orchestrator.resurrect("thread-1", 2);

		expect(restored?.tabId).toBe("a");
		expect(orchestrator.getState("a")).toBe("active");
		expect(ports.migrateView).toHaveBeenCalledWith("a", 2);
		expect(ports.persistResurrectedTab).toHaveBeenCalledWith("a", "thread-1", 2);
		expect(ports.focusTab).toHaveBeenCalledWith("a", 2);

		scheduler.advance(10_000);
		await flushPromises();
		expect(ports.closeView).not.toHaveBeenCalled();
	});

	it("re-arms pending destruction when the thread becomes busy again", async () => {
		const scheduler = new FakeScheduler();
		const ports = createPorts();
		const orchestrator = createOrchestrator(ports, scheduler);
		ports.isThreadBusy.mockReturnValue(true);
		orchestrator.register("a", { windowId: 1, threadId: "thread-1" });
		await orchestrator.closeTab("a");

		scheduler.advance(5000);
		await flushPromises();
		expect(ports.closeView).not.toHaveBeenCalled();
		expect(orchestrator.getState("a")).toBe("pending-destroy");

		ports.isThreadBusy.mockReturnValue(false);
		scheduler.advance(5000);
		await flushPromises();
		expect(ports.closeView).toHaveBeenCalledWith("a", false);
	});

	it("destroying a closed tab is idempotent", async () => {
		const scheduler = new FakeScheduler();
		const ports = createPorts();
		const orchestrator = createOrchestrator(ports, scheduler);
		orchestrator.register("a", { windowId: 1 });

		const [first, second] = await Promise.all([
			orchestrator.closeTab("a"),
			orchestrator.closeTab("a"),
		]);

		expect([first, second].sort()).toEqual(["already-destroyed", "destroying"]);
		expect(ports.closeView).toHaveBeenCalledTimes(1);
	});

	it("cleans up metadata when closing a tab without a live view", async () => {
		const scheduler = new FakeScheduler();
		const ports = createPorts();
		const orchestrator = createOrchestrator(ports, scheduler);
		ports.isViewAlive.mockReturnValue(false);
		orchestrator.register("a", { windowId: 1 });

		await orchestrator.closeTab("a");
		expect(ports.cleanupWithoutView).toHaveBeenCalledWith("a", 1);
		expect(orchestrator.get("a")).toBeUndefined();
	});

	it("keeps sleeping tab metadata when its view is destroyed", async () => {
		const scheduler = new FakeScheduler();
		const ports = createPorts();
		const orchestrator = createOrchestrator(ports, scheduler);
		orchestrator.register("a", { windowId: 1, isSleeping: true });

		await expect(orchestrator.handleViewDestroyed("a")).resolves.toBe(false);
		expect(ports.onSleepingViewDestroyed).toHaveBeenCalledWith("a");
		expect(ports.cleanupAfterDestroy).not.toHaveBeenCalled();
		expect(orchestrator.getState("a")).toBe("sleeping");
	});

	it("finalizes non-sleeping tabs exactly once", async () => {
		const scheduler = new FakeScheduler();
		const ports = createPorts();
		const orchestrator = createOrchestrator(ports, scheduler);
		orchestrator.register("a", { windowId: 1 });

		await expect(orchestrator.handleViewDestroyed("a")).resolves.toBe(true);
		await expect(orchestrator.handleViewDestroyed("a")).resolves.toBe(false);
		expect(ports.cleanupAfterDestroy).toHaveBeenCalledTimes(1);
	});

	it("drops a pending tab whose view died instead of resurrecting it", async () => {
		const scheduler = new FakeScheduler();
		const ports = createPorts();
		const orchestrator = createOrchestrator(ports, scheduler);
		ports.isThreadBusy.mockReturnValue(true);
		orchestrator.register("a", { windowId: 1, threadId: "thread-1" });
		await orchestrator.closeTab("a");
		ports.isViewAlive.mockReturnValue(false);

		await expect(orchestrator.resurrect("thread-1", 2)).resolves.toBeNull();
		expect(orchestrator.get("a")).toBeUndefined();
		expect(ports.cleanupWithoutView).toHaveBeenCalledWith("a", 1);
	});

	it("activation cancels a pending destroy", async () => {
		const scheduler = new FakeScheduler();
		const ports = createPorts();
		const orchestrator = createOrchestrator(ports, scheduler);
		ports.isThreadBusy.mockReturnValue(true);
		orchestrator.register("a", { windowId: 1, threadId: "thread-1" });
		await orchestrator.closeTab("a");

		expect(orchestrator.activate("a", 1)).toBe(true);
		expect(orchestrator.getState("a")).toBe("active");

		scheduler.advance(10_000);
		await flushPromises();
		expect(ports.closeView).not.toHaveBeenCalled();
	});

	it("transfers live tabs between windows", async () => {
		const scheduler = new FakeScheduler();
		const ports = createPorts();
		const orchestrator = createOrchestrator(ports, scheduler);
		orchestrator.register("a", { windowId: 1 });
		orchestrator.activate("a", 1);

		await expect(orchestrator.transfer("a", 2)).resolves.toBe(true);
		expect(ports.migrateView).toHaveBeenCalledWith("a", 2);
		expect(orchestrator.get("a")?.windowId).toBe(2);
	});
});
