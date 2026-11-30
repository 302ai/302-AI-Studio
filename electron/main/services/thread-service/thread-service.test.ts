import type { IpcMainInvokeEvent } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { broadcastChannelToAllMock, deleteThreadMock } = vi.hoisted(() => ({
	broadcastChannelToAllMock: vi.fn(),
	deleteThreadMock: vi.fn(async () => {}),
}));

vi.mock("../broadcast-service", () => ({
	broadcastService: { broadcastChannelToAll: broadcastChannelToAllMock },
}));

vi.mock("../storage-service/thread-storage", () => ({
	threadStorage: {
		deleteThread: deleteThreadMock,
	},
}));

import { ThreadService } from "./index";

const event = {} as IpcMainInvokeEvent;

beforeEach(() => {
	vi.clearAllMocks();
});

describe("ThreadService", () => {
	it("broadcasts thread-list-updated after deletion", async () => {
		const service = new ThreadService();
		await expect(service.deleteThread(event, "t1")).resolves.toBe(true);

		expect(deleteThreadMock).toHaveBeenCalledWith("t1");
		expect(broadcastChannelToAllMock).toHaveBeenCalledWith("broadcast-event", {
			broadcastEvent: "thread-list-updated",
			data: {},
		});
	});
});
