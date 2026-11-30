import type { IpcMainInvokeEvent } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { emitMock, broadcastToAllMock, getCodeAgentConfigMock } = vi.hoisted(() => ({
	emitMock: vi.fn(),
	broadcastToAllMock: vi.fn(async () => {}),
	getCodeAgentConfigMock: vi.fn(),
}));

vi.mock("../broadcast-service", () => ({
	emitter: { emit: emitMock },
	broadcastService: { broadcastToAll: broadcastToAllMock },
}));

vi.mock("../storage-service/code-agent/code-agent-storage", () => ({
	codeAgentStorage: { getCodeAgentConfig: getCodeAgentConfigMock },
}));

import { ThreadStateService } from "./index";

const event = {} as IpcMainInvokeEvent;

beforeEach(() => {
	vi.clearAllMocks();
});

describe("ThreadStateService", () => {
	it("broadcasts only real busy-state transitions", async () => {
		const service = new ThreadStateService();

		await service.updateBusyState(event, { threadId: "t1", isBusy: true, reason: "streaming" });
		await service.updateBusyState(event, { threadId: "t1", isBusy: true, reason: "streaming" });
		await service.updateBusyState(event, { threadId: "t1", isBusy: false });

		expect(emitMock).toHaveBeenCalledTimes(2);
		expect(broadcastToAllMock).toHaveBeenCalledTimes(2);
		expect(service.isThreadBusy("t1")).toBe(false);
	});

	it("ignores empty thread ids and returns a snapshot", async () => {
		const service = new ThreadStateService();

		await service.updateBusyState(event, { threadId: "", isBusy: true });
		await service.updateBusyState(event, { threadId: "t1", isBusy: true, reason: "title" });

		expect(await service.getBusyThreads(event)).toEqual({
			t1: { isBusy: true, reason: "title" },
		});
		expect(broadcastToAllMock).toHaveBeenCalledTimes(1);
	});

	it("isolates failures when looking up local agent configs", async () => {
		const service = new ThreadStateService();
		await service.updateBusyState(event, { threadId: "local", isBusy: true });
		await service.updateBusyState(event, { threadId: "remote", isBusy: true });
		await service.updateBusyState(event, { threadId: "broken", isBusy: true });

		getCodeAgentConfigMock.mockImplementation(async (threadId: string) => {
			if (threadId === "broken") throw new Error("storage down");
			return {
				isOK: true,
				data: { type: threadId === "local" ? "local" : "remote" },
			};
		});

		await expect(service.getBusyLocalAgentThreads(event)).resolves.toEqual(["local"]);
	});

	it("clears all state", async () => {
		const service = new ThreadStateService();
		await service.updateBusyState(event, { threadId: "t1", isBusy: true });
		service.clearAll();

		expect(await service.getBusyThreads(event)).toEqual({});
	});
});
