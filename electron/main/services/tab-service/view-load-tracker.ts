import type { WebContents } from "electron";

type TrackableWebContents = Pick<
	WebContents,
	"isLoading" | "isDestroyed" | "getURL" | "once" | "removeListener"
>;

export type TrackableView = {
	webContents: TrackableWebContents;
};

export interface ViewLoadTrackerOptions {
	setTimeoutFn?: typeof setTimeout;
	clearTimeoutFn?: typeof clearTimeout;
}

const waitForViewReady = (view: TrackableView): Promise<void> =>
	new Promise((resolve) => {
		const webContents = view.webContents;

		if (webContents.isDestroyed()) {
			resolve();
			return;
		}

		if (!webContents.isLoading() && webContents.getURL()) {
			resolve();
			return;
		}

		let settled = false;
		const done = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve();
		};

		const cleanup = () => {
			webContents.removeListener("did-finish-load", done);
			webContents.removeListener("did-fail-load", done);
			webContents.removeListener("did-stop-loading", done);
			webContents.removeListener("destroyed", done);
		};

		webContents.once("did-finish-load", done);
		webContents.once("did-fail-load", done);
		webContents.once("did-stop-loading", done);
		webContents.once("destroyed", done);
	});

export class ViewLoadTracker {
	private pending: Promise<void>[] = [];
	private readonly setTimeoutFn: typeof setTimeout;
	private readonly clearTimeoutFn: typeof clearTimeout;

	constructor(options: ViewLoadTrackerOptions = {}) {
		this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
		this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
	}

	track(view: TrackableView) {
		this.pending.push(waitForViewReady(view));
	}

	get pendingCount(): number {
		return this.pending.length;
	}

	async waitForAll(timeoutMs: number) {
		const pending = this.pending;
		this.pending = [];

		if (pending.length === 0) return;

		let timer: ReturnType<typeof setTimeout> | null = null;
		const timeout = new Promise<void>((resolve) => {
			timer = this.setTimeoutFn(resolve, timeoutMs);
		});

		try {
			await Promise.race([Promise.allSettled(pending), timeout]);
		} finally {
			// Do not keep the event loop alive after all views have loaded.
			if (timer !== null) {
				this.clearTimeoutFn(timer);
			}
		}
	}
}
