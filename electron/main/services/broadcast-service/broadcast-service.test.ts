import type { IpcMainInvokeEvent } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { webContentsState } = vi.hoisted(() => ({
	webContentsState: {
		all: [] as Array<{
			id: number;
			isDestroyed: () => boolean;
			send: ReturnType<typeof vi.fn>;
		}>,
	},
}));

vi.mock("electron", () => ({
	webContents: {
		getAllWebContents: () => webContentsState.all,
	},
}));

import { BroadcastService, emitter } from "./index";

const makeWebContents = (
	id: number,
	overrides: { destroyed?: boolean; throws?: boolean } = {},
) => ({
	id,
	isDestroyed: () => overrides.destroyed ?? false,
	send: vi.fn(() => {
		if (overrides.throws) throw new Error("send failed");
	}),
});

beforeEach(() => {
	webContentsState.all = [];
});

describe("BroadcastService", () => {
	it("broadcasts to all live webContents", async () => {
		const service = new BroadcastService();
		const first = makeWebContents(1);
		const second = makeWebContents(2);
		const destroyed = makeWebContents(3, { destroyed: true });
		webContentsState.all = [first, second, destroyed];

		const event = { sender: { id: 1 } } as unknown as IpcMainInvokeEvent;
		await service.broadcastToAll(event, "thread-list-updated", { value: 1 });

		expect(first.send).toHaveBeenCalledWith("broadcast-event", {
			broadcastEvent: "thread-list-updated",
			data: { value: 1 },
			sourceWebContentsId: -1,
		});
		expect(second.send).toHaveBeenCalledTimes(1);
		expect(destroyed.send).not.toHaveBeenCalled();
	});

	it("excludes the sender", async () => {
		const service = new BroadcastService();
		const sender = makeWebContents(10);
		const peer = makeWebContents(11);
		webContentsState.all = [sender, peer];

		const event = { sender: { id: 10 } } as unknown as IpcMainInvokeEvent;
		await service.broadcastExcludeSource(event, "thread-list-updated", {});

		expect(sender.send).not.toHaveBeenCalled();
		expect(peer.send).toHaveBeenCalledWith(
			"broadcast-event",
			expect.objectContaining({ sourceWebContentsId: 10 }),
		);
	});

	it("isolates send failures and skips destroyed targets", async () => {
		const service = new BroadcastService();
		const failing = makeWebContents(20, { throws: true });
		const healthy = makeWebContents(21);
		webContentsState.all = [failing, healthy];

		expect(() => service.broadcastChannelToAll("channel", {})).not.toThrow();
		expect(failing.send).toHaveBeenCalledTimes(1);
		expect(healthy.send).toHaveBeenCalledTimes(1);
	});

	it("forwards persisted-state sync to every webContents except the source", async () => {
		new BroadcastService();
		const source = makeWebContents(30);
		const peer = makeWebContents(31);
		webContentsState.all = [source, peer];

		emitter.emit("persisted-state:sync", {
			sendKey: "sync-key",
			syncValue: { a: 1 },
			sourceWebContentsId: 30,
		});

		expect(source.send).not.toHaveBeenCalledWith("sync-key", expect.anything());
		expect(peer.send).toHaveBeenCalledWith("sync-key", { a: 1 });
	});
});
