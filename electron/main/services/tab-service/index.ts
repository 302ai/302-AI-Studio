import { MAX_TABS_PER_WINDOW } from "@shared/constants/tab";
import { createLogger } from "@shared/logger";
import type { CodeAgentConfigMetadata, CodeAgentMetadata } from "@shared/storage/code-agent";
import {
	isChatTab,
	type ChatMessage,
	type Tab,
	type TabState,
	type TabType,
	type ThreadParmas,
} from "@shared/types";
import { BrowserWindow, ipcMain, WebContentsView, type IpcMainInvokeEvent } from "electron";
import { isNull, isUndefined } from "es-toolkit";
import { nanoid } from "nanoid";
import { stringify } from "superjson";
import { isMac, TITLE_BAR_HEIGHT } from "../../constants";
import { WebContentsFactory } from "../../factories/web-contents-factory";
import {
	withDevToolsShortcuts,
	withLifecycleHandlers,
	withLoadHandlers,
} from "../../mixins/web-contents-mixins";
import { createInitialCodeAgentConfig } from "../../utils/code-agent-config-utils";
import { TempStorage } from "../../utils/temp-storage";
import { emitter } from "../broadcast-service";
import { shortcutService } from "../shortcut-service";
import { storageService } from "../storage-service";
import { codeAgentGlobalConfigsStorage } from "../storage-service/code-agent/code-agent-storage";
import { providerStorage } from "../storage-service/provider-storage";
import { sessionStorage } from "../storage-service/session-storage";
import { tabStorage } from "../storage-service/tab-storage";
import { threadStorage } from "../storage-service/thread-storage";
import { threadStateService } from "../thread-state-service";
import { LRUTabManager, type TabUsageMetrics } from "./lru-tab-manager";
import { MemoryManager } from "./memory-manager";
import { createElectronSnapshotProvider } from "./memory-snapshot";
import { TabLifecycleOrchestrator, type TabLifecyclePorts } from "./tab-lifecycle-orchestrator";
import { ViewLoadTracker } from "./view-load-tracker";

const logger = createLogger("services");

/** Thrown when a view is created for a tab that was destroyed meanwhile. */
class StaleTabViewError extends Error {
	constructor(tabId: string) {
		super(`Tab ${tabId} was destroyed while its view was being created`);
		this.name = "StaleTabViewError";
	}
}

type TabConfig = {
	title: string;
	getHref: (id: string) => string;
};

const TAB_CONFIGS: Record<TabType, TabConfig> = {
	chat: { title: "New Chat", getHref: (id) => `/chat/${id}` },
	"chat-vibe-claude": { title: "Claude Code", getHref: (id) => `/chat/${id}` },
	"chat-vibe-openclaw": { title: "OpenClaw", getHref: (id) => `/chat/${id}` },
	settings: { title: "Settings", getHref: () => "/settings/general-settings" },
	aiApplications: { title: "AI Applications", getHref: () => "/ai-applications" },
	codeAgent: { title: "Code Agent", getHref: () => "/code-agent" },
	htmlPreview: { title: "HTML Preview", getHref: (id) => `/html-preview/${id}` },
	helpDocs: { title: "Help Docs", getHref: () => "https://studio.302ai.cn/zh/docs" },
	skillsHub: { title: "302 Skills Hub", getHref: () => "https://api-skills.302ai.cn" },
	openClawWebUi: { title: "OpenClaw WebUI", getHref: () => "about:blank" },
} as const;

const getTabConfig = (type: TabType) => TAB_CONFIGS[type] || TAB_CONFIGS.chat;

async function getInitialCodeAgentConfig(threadId: string): Promise<CodeAgentConfigMetadata> {
	const existingConfig = await storageService.getItemInternal(
		`CodeAgentStorage:code-agent-config-state-${threadId}`,
	);
	if (!isNull(existingConfig)) return existingConfig as CodeAgentConfigMetadata;

	const { data: globalConfigs } = await codeAgentGlobalConfigsStorage.getGlobalConfigs();
	return createInitialCodeAgentConfig(threadId, globalConfigs);
}

interface TabAccessInfo {
	lastAccessTime: number;
	isBusy: boolean;
}

export class TabService {
	private tabViewMap: Map<string, WebContentsView>;
	private tabMap: Map<string, Tab>;
	private windowTabView: Map<number, WebContentsView[]>;
	private windowActiveTabId: Map<number, string>;
	private windowShellView: Map<number, WebContentsView>;
	private tempFileRegistry: Map<string, string[]>; // tabId -> tempFilePaths[]
	private tabAccessHistory: Map<string, TabAccessInfo>;
	private tabWindowMap: Map<string, number>; // tabId -> windowId
	private lifecycle: TabLifecycleOrchestrator;
	private sleepInFlight: Set<string>;
	private wakeInFlight: Map<string, Promise<WebContentsView | undefined>>;
	private discardedViews: WeakSet<WebContentsView>;
	private memoryManager: MemoryManager;
	private memoryManagerStarted: boolean;
	private initialLoadTracker: ViewLoadTracker;

	constructor() {
		this.tabViewMap = new Map();
		this.tabMap = new Map();
		this.windowTabView = new Map();
		this.windowActiveTabId = new Map();
		this.windowShellView = new Map();
		this.tempFileRegistry = new Map();
		this.tabAccessHistory = new Map();
		this.tabWindowMap = new Map();
		this.sleepInFlight = new Set();
		this.wakeInFlight = new Map();
		this.discardedViews = new WeakSet();
		this.lifecycle = new TabLifecycleOrchestrator(this.createLifecyclePorts());
		this.memoryManager = new MemoryManager({ getSnapshot: createElectronSnapshotProvider() });
		this.memoryManagerStarted = false;
		this.initialLoadTracker = new ViewLoadTracker();

		// Listen for thread busy state changes to handle pending destructions
		emitter.on(
			"thread-busy-state-changed",
			(data: { threadId: string; isBusy: boolean; reason?: string }) => {
				if (!data.isBusy) {
					this.checkPendingDestruction(data.threadId);
				}
			},
		);

		// Sync in-memory tabMap with external storage changes (from renderer PersistedState)
		emitter.on("persisted-state:sync", ({ sendKey, syncValue }) => {
			if (sendKey === "TabStorage:tab-bar-state") {
				const tabState = syncValue as TabState;
				Object.values(tabState).forEach((windowTabs) => {
					windowTabs.tabs.forEach((tab) => {
						const existingTab = this.tabMap.get(tab.id);
						if (existingTab && existingTab.type !== tab.type) {
							existingTab.type = tab.type;
						}
					});
				});
			}
		});
	}

	/**
	 * Electron implementation of the pure lifecycle orchestrator ports.
	 * Keeping every BrowserWindow / WebContentsView touch-point here lets the
	 * state machine and orchestration run in Vitest without a GUI.
	 */
	private createLifecyclePorts(): TabLifecyclePorts {
		return {
			getTabWindowId: (tabId) => this.tabWindowMap.get(tabId),
			isThreadBusy: (tabId) => {
				const tab = this.tabMap.get(tabId);
				return tab?.threadId ? threadStateService.isThreadBusy(tab.threadId) : false;
			},
			isViewAlive: (tabId) => {
				const view = this.tabViewMap.get(tabId);
				return !!view && !view.webContents.isDestroyed();
			},
			detachView: (tabId) => {
				const view = this.tabViewMap.get(tabId);
				const windowId = this.tabWindowMap.get(tabId);
				if (!view || isUndefined(windowId)) return;
				const window = BrowserWindow.fromId(windowId);
				if (window && !window.isDestroyed()) {
					window.contentView.removeChildView(view);
				}
			},
			closeView: (tabId, waitForBeforeUnload) => {
				const view = this.tabViewMap.get(tabId);
				if (view && !view.webContents.isDestroyed()) {
					view.webContents.close({ waitForBeforeUnload });
				}
			},
			cleanupWithoutView: async (tabId, windowId) => {
				const tab = this.tabMap.get(tabId);
				if (tab) {
					await this.performTabBusinessCleanup(tab);
				}
				this.cleanupTabTempFiles(tabId);
				this.removeTabMappings(tabId, windowId);
			},
			cleanupAfterDestroy: async (tabId, windowId) => {
				const tab = this.tabMap.get(tabId);
				if (tab) {
					await this.performTabBusinessCleanup(tab);
				}
				this.removeTabMappings(tabId, windowId);
				this.cleanupTabTempFiles(tabId);
			},
			onSleepingViewDestroyed: (tabId) => {
				this.tabViewMap.delete(tabId);
				this.cleanupTabTempFiles(tabId);
			},
			migrateView: async (tabId, toWindowId) => {
				const view = this.tabViewMap.get(tabId);
				if (!view || view.webContents.isDestroyed()) return;

				const fromWindowId = this.tabWindowMap.get(tabId);
				if (!isUndefined(fromWindowId) && fromWindowId !== toWindowId) {
					const fromWindow = BrowserWindow.fromId(fromWindowId);
					if (fromWindow && !fromWindow.isDestroyed()) {
						fromWindow.contentView.removeChildView(view);
					}
					this.removeViewFromWindowList(fromWindowId, tabId, view);
				}
				this.tabWindowMap.set(tabId, toWindowId);

				const targetWindow = BrowserWindow.fromId(toWindowId);
				if (isNull(targetWindow) || targetWindow.isDestroyed()) return;

				if (fromWindowId !== toWindowId) {
					view.webContents
						.executeJavaScript(
							`
					window.windowId = "${toWindowId}";
					if (window.dispatchEvent) {
						window.dispatchEvent(new CustomEvent('windowIdChanged', {
							detail: { newWindowId: "${toWindowId}" }
						}));
					}
				`,
						)
						.catch((err) =>
							logger.error("Failed to update windowId during migration:", err),
						);
					shortcutService.getEngine().attachToView(view, toWindowId, tabId);
				}

				this.attachViewToWindow(targetWindow, view);
				const views = this.windowTabView.get(toWindowId) || [];
				if (!views.includes(view)) {
					views.push(view);
					this.windowTabView.set(toWindowId, views);
				}
			},
			persistResurrectedTab: async (tabId, _threadId, toWindowId) => {
				const tab = this.tabMap.get(tabId);
				if (!tab) return;

				const tabState = await tabStorage.getItemInternal("tab-bar-state");
				if (isNull(tabState)) return;

				// Remove stale copies from every window before re-adding the tab.
				for (const windowId of Object.keys(tabState)) {
					const tabs = tabState[windowId]?.tabs;
					if (!Array.isArray(tabs)) {
						tabState[windowId] = { tabs: [] };
						continue;
					}
					tabState[windowId] = { tabs: tabs.filter((t) => t.id !== tabId) };
				}

				const windowIdStr = toWindowId.toString();
				const currentTabs = tabState[windowIdStr]?.tabs ?? [];
				const restoredTab = { ...tab, active: true };
				tabState[windowIdStr] = {
					tabs: [...currentTabs.map((t) => ({ ...t, active: false })), restoredTab],
				};
				await tabStorage.setItemInternal("tab-bar-state", tabState);
			},
			focusTab: async (tabId, windowId) => {
				const window = BrowserWindow.fromId(windowId);
				if (window && !window.isDestroyed()) {
					await this.switchActiveTab(window, tabId);
				}
			},
		};
	}

	/** Remove a tab's view from a window's bookkeeping (and active mapping). */
	private removeViewFromWindowList(windowId: number, tabId: string, view: WebContentsView): void {
		const views = this.windowTabView.get(windowId);
		if (!isUndefined(views)) {
			this.windowTabView.set(
				windowId,
				views.filter((candidate) => candidate !== view),
			);
		}
		if (this.windowActiveTabId.get(windowId) === tabId) {
			this.windowActiveTabId.delete(windowId);
		}
	}

	/** Remove all in-memory mappings for a tab. Idempotent. */
	private removeTabMappings(tabId: string, windowId: number): void {
		const view = this.tabViewMap.get(tabId);
		this.tabViewMap.delete(tabId);
		this.tabMap.delete(tabId);
		this.tabWindowMap.delete(tabId);
		this.sleepInFlight.delete(tabId);
		this.wakeInFlight.delete(tabId);

		if (view) {
			for (const [candidateWindowId, views] of this.windowTabView.entries()) {
				if (views.includes(view)) {
					this.windowTabView.set(
						candidateWindowId,
						views.filter((candidate) => candidate !== view),
					);
				}
			}
		}

		if (this.windowActiveTabId.get(windowId) === tabId) {
			this.windowActiveTabId.delete(windowId);
		}
		for (const [candidateWindowId, activeTabId] of this.windowActiveTabId.entries()) {
			if (activeTabId === tabId) {
				this.windowActiveTabId.delete(candidateWindowId);
			}
		}
	}

	async handleUpdateTabType(
		_event: IpcMainInvokeEvent,
		tabId: string,
		type: TabType,
	): Promise<void> {
		const tab = this.tabMap.get(tabId);
		if (!tab) return;

		// 1. Update in-memory state
		tab.type = type;

		// 2. Update storage (this will trigger broadcast to all renderers)
		await tabStorage.updateTabProperty(tabId, { type });

		logger.debug(`[TabService] Tab ${tabId} type explicitly updated to ${type}`);
	}

	async startMemoryManagerAfterInitialLoad(timeoutMs: number = 10_000) {
		if (this.memoryManagerStarted) return;

		await this.initialLoadTracker.waitForAll(timeoutMs);
		this.startMemoryManager();
	}

	private startMemoryManager() {
		if (this.memoryManagerStarted) return;
		this.memoryManagerStarted = true;
		this.memoryManager.start(() => this.checkAndSleepTabs());
		this.memoryManager.requestImmediateCheck();
	}

	private trackInitialViewLoad(view: WebContentsView) {
		if (this.memoryManagerStarted) return;
		this.initialLoadTracker.track(view);
	}

	private requestMemoryCheckOnNewView() {
		if (!this.memoryManagerStarted) return;
		this.memoryManager.requestImmediateCheck();
	}

	private async checkAndSleepTabs() {
		const windows = BrowserWindow.getAllWindows();
		const focusedWindow = BrowserWindow.getFocusedWindow();

		for (const window of windows) {
			if (window.isDestroyed()) continue;

			const isFocused = focusedWindow && window.id === focusedWindow.id;
			const maxBackgroundTabs = isFocused ? 10 : 5;

			const activeTabId = this.windowActiveTabId.get(window.id);
			const views = this.windowTabView.get(window.id) || [];
			const metrics: TabUsageMetrics[] = [];

			for (const view of views) {
				let tabId: string | undefined;
				for (const [id, v] of this.tabViewMap.entries()) {
					if (v === view) {
						tabId = id;
						break;
					}
				}

				if (tabId) {
					const tab = this.tabMap.get(tabId);
					const isThreadBusy = tab?.threadId
						? threadStateService.isThreadBusy(tab.threadId)
						: false;

					const access = this.tabAccessHistory.get(tabId) || {
						lastAccessTime: 0,
						isBusy: false,
					};
					metrics.push({
						tabId,
						lastAccessTime: access.lastAccessTime,
						isBusy: isThreadBusy,
						isActive: tabId === activeTabId,
					});
				}
			}

			const tabsToSleep = LRUTabManager.calculateEvictions(metrics, maxBackgroundTabs);

			for (const tabId of tabsToSleep) {
				await this.sleepTab(tabId);
			}
		}
	}

	private checkPendingDestruction(threadId: string) {
		// Re-arm every pending tab for this thread; the orchestrator is
		// generation-guarded, so a resurrected tab cannot be destroyed by a
		// stale timer.
		this.lifecycle.notifyThreadIdle(threadId);
	}

	/**
	 * Attempt to resurrect a tab that is pending destruction for a specific thread.
	 * If found, it re-attaches the view to the target window and restores its state.
	 */
	private async resurrectTab(targetWindow: BrowserWindow, threadId: string): Promise<Tab | null> {
		const record = await this.lifecycle.resurrect(threadId, targetWindow.id);
		if (!record) return null;
		return this.tabMap.get(record.tabId) ?? null;
	}

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	private async getSnapshotFromRenderer(view: WebContentsView, tabId: string): Promise<any> {
		return new Promise((resolve) => {
			let settled = false;
			const cleanup = () => {
				if (settled) return;
				settled = true;
				ipcMain.removeListener("tab:snapshot-data", listener);
				clearTimeout(timeout);
			};

			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const listener = (event: any, snapshot: any) => {
				if (event.sender.id === view.webContents.id) {
					cleanup();
					resolve(snapshot);
				}
			};

			ipcMain.on("tab:snapshot-data", listener);

			// Timeout after 500ms (we don't want to block sleep too long)
			const timeout = setTimeout(() => {
				logger.warn(`[TabService] Snapshot timeout for tab ${tabId}`);
				cleanup();
				resolve(null);
			}, 500);

			try {
				view.webContents.send("tab:request-snapshot");
			} catch (error) {
				logger.warn(`[TabService] Failed to request snapshot for tab ${tabId}:`, error);
				cleanup();
				resolve(null);
			}
		});
	}

	private isTabActiveInAnyWindow(tabId: string): boolean {
		for (const activeTabId of this.windowActiveTabId.values()) {
			if (activeTabId === tabId) return true;
		}
		return false;
	}

	private async sleepTab(tabId: string) {
		if (this.sleepInFlight.has(tabId)) {
			logger.debug(`[TabService] Sleep already in progress for tab ${tabId}, skipping`);
			return;
		}

		this.sleepInFlight.add(tabId);
		try {
			const view = this.tabViewMap.get(tabId);
			const tab = this.tabMap.get(tabId);

			if (!view || !tab || tab.isSleeping) return;
			if (view.webContents.isDestroyed()) return;
			if (this.isTabActiveInAnyWindow(tabId) || this.lifecycle.isPendingDestroy(tabId)) {
				return;
			}

			logger.info(`[TabService] Sleeping tab ${tabId}`);

			// 1. Snapshot UI state. This awaits the renderer, so every
			// precondition must be re-validated afterwards.
			try {
				const uiState = await this.getSnapshotFromRenderer(view, tabId);
				if (uiState) {
					tab.uiState = uiState;
					logger.info(`[TabService] Captured UI state for tab ${tabId}`, uiState);
				}
			} catch (error) {
				logger.error(`[TabService] Failed to snapshot tab ${tabId}:`, error);
			}

			// 2. The tab may have been activated, closed, destroyed or woken
			// while the snapshot was in flight. Never destroy a live view.
			const currentView = this.tabViewMap.get(tabId);
			const currentTab = this.tabMap.get(tabId);
			if (
				currentView !== view ||
				!currentTab ||
				view.webContents.isDestroyed() ||
				this.isTabActiveInAnyWindow(tabId) ||
				this.lifecycle.isPendingDestroy(tabId) ||
				this.lifecycle.getState(tabId) === "destroyed"
			) {
				logger.info(`[TabService] Tab ${tabId} changed while sleeping, aborting`);
				return;
			}

			if (!this.lifecycle.getState(tabId)) {
				// Defensive: tabs created before the lifecycle registry was
				// populated still need to be tracked before sleeping.
				this.lifecycle.register(tabId, {
					windowId: this.tabWindowMap.get(tabId) ?? -1,
					threadId: tab.threadId,
				});
			}
			if (!this.lifecycle.markSleeping(tabId)) {
				logger.info(`[TabService] Tab ${tabId} is not eligible for sleep, aborting`);
				return;
			}

			tab.isSleeping = true;
			this.tabMap.set(tabId, tab);

			// 3. Remove view from window
			const window = this.findWindowForTab(tabId);
			if (window) {
				window.contentView.removeChildView(view);
				this.removeViewFromWindowList(window.id, tabId, view);
			}

			// 4. Destroy WebContents. The `destroyed` handler keeps the tab
			// metadata because the lifecycle state is `sleeping`.
			view.webContents.close({ waitForBeforeUnload: true });
			this.tabViewMap.delete(tabId);
		} finally {
			this.sleepInFlight.delete(tabId);
		}
	}

	private async wakeTab(
		window: BrowserWindow,
		tabId: string,
	): Promise<WebContentsView | undefined> {
		const inFlight = this.wakeInFlight.get(tabId);
		if (inFlight) return inFlight;

		const wakePromise = this.performWakeTab(window, tabId);
		this.wakeInFlight.set(tabId, wakePromise);
		try {
			return await wakePromise;
		} finally {
			if (this.wakeInFlight.get(tabId) === wakePromise) {
				this.wakeInFlight.delete(tabId);
			}
		}
	}

	private async performWakeTab(
		window: BrowserWindow,
		tabId: string,
	): Promise<WebContentsView | undefined> {
		const tab = this.tabMap.get(tabId);
		if (!tab || !tab.isSleeping) return undefined;
		if (window.isDestroyed()) return undefined;

		logger.debug(`[TabService] Waking tab ${tabId}`);

		let view: WebContentsView;
		try {
			view = await this.newWebContentsView(window.id, tab, { reviveDestroyed: false });
		} catch (error) {
			if (error instanceof StaleTabViewError) {
				logger.info(`[TabService] Tab ${tabId} was destroyed while waking, aborting`);
				return undefined;
			}
			throw error;
		}

		// The tab may have been closed while the view was being created.
		const state = this.lifecycle.getState(tabId);
		if (!this.tabMap.has(tabId) || state === "destroyed" || state === "pending-destroy") {
			this.discardView(tabId, view);
			return undefined;
		}

		tab.isSleeping = false;
		this.lifecycle.markAwake(tabId, window.id);

		// Add to window views list
		const views = this.windowTabView.get(window.id) || [];
		if (!views.includes(view)) {
			views.push(view);
			this.windowTabView.set(window.id, views);
		}

		return view;
	}

	/** Close a view whose tab was destroyed while creation was in flight. */
	private discardView(tabId: string, view: WebContentsView): void {
		this.discardedViews.add(view);
		this.tabViewMap.delete(tabId);
		for (const [windowId, views] of this.windowTabView.entries()) {
			if (views.includes(view)) {
				this.windowTabView.set(
					windowId,
					views.filter((candidate) => candidate !== view),
				);
			}
		}
		try {
			if (!view.webContents.isDestroyed()) {
				view.webContents.close({ waitForBeforeUnload: false });
			}
		} catch (error) {
			logger.warn(`[TabService] Failed to discard stale view for tab ${tabId}:`, error);
		}
	}

	private scheduleWindowResize(window: BrowserWindow) {
		if (window.isDestroyed()) return;
		setTimeout(() => {
			if (window.isDestroyed()) return;
			this.handleWindowResize(window);
		}, 0);
	}

	// ******************************* Private Methods ******************************* //
	private async newWebContentsView(
		windowId: number,
		tab: Tab,
		options: { reviveDestroyed?: boolean } = {},
	): Promise<WebContentsView> {
		if (
			!this.lifecycle.register(tab.id, {
				windowId,
				threadId: tab.threadId,
				isSleeping: tab.isSleeping,
				reviveDestroyed: options.reviveDestroyed ?? true,
			})
		) {
			throw new StaleTabViewError(tab.id);
		}

		let view: WebContentsView;
		const tempFiles: string[] = [];

		if (
			tab.type === "aiApplications" ||
			tab.type === "helpDocs" ||
			tab.type === "skillsHub" ||
			tab.type === "openClawWebUi"
		) {
			view = WebContentsFactory.createAiApplicationView({
				windowId,
				type: "aiApplication",
			});
		} else {
			// A view can be recreated after sleep; drop the previous temp files
			// before writing a fresh set for this incarnation.
			this.cleanupTabTempFiles(tab.id);

			const [thread, messages, codeAgentConfig, claudeCodeAgentState, openclawConfig] =
				await Promise.all([
					storageService.getItemInternal("app-thread:" + tab.threadId),
					storageService.getItemInternal("app-chat-messages:" + tab.threadId),
					getInitialCodeAgentConfig(tab.threadId),
					storageService.getItemInternal(
						`CodeAgentStorage:claude-code-agent-state-${tab.threadId}`,
					),
					storageService.getItemInternal(
						`OpenClawStorage:openclaw-config-state-${tab.threadId}`,
					),
				]);

			try {
				const threadFilePath = TempStorage.writeData(thread, "thread");
				tempFiles.push(threadFilePath);
				const messagesFilePath = TempStorage.writeData(messages, "messages");
				tempFiles.push(messagesFilePath);
				const codeAgentConfigFilePath = TempStorage.writeData(
					codeAgentConfig,
					"code-agent-config",
				);
				tempFiles.push(codeAgentConfigFilePath);
				const claudeCodeAgentStateFilePath = TempStorage.writeData(
					claudeCodeAgentState,
					"claude-code-agent-state",
				);
				tempFiles.push(claudeCodeAgentStateFilePath);
				const openclawConfigFilePath = TempStorage.writeData(
					openclawConfig,
					"openclaw-config",
				);
				tempFiles.push(openclawConfigFilePath);

				// Create view using factory
				view = WebContentsFactory.createTabView({
					windowId,
					type: "tab",
					tab,
					threadFilePath,
					messagesFilePath,
					codeAgentConfigFilePath,
					claudeCodeAgentStateFilePath,
					openclawConfigFilePath,
				});
			} catch (error) {
				tempFiles.forEach((filePath) => TempStorage.cleanupFile(filePath));
				throw error;
			}

			this.tempFileRegistry.set(tab.id, tempFiles);
		}

		// Add devTools shortcuts
		withDevToolsShortcuts(view);
		withLoadHandlers(view, {
			baseUrl:
				tab.type === "aiApplications" ||
				tab.type === "helpDocs" ||
				tab.type === "skillsHub" ||
				tab.type === "openClawWebUi"
					? tab.href
					: MAIN_WINDOW_VITE_DEV_SERVER_URL || "app://localhost",
			showLoadingPage:
				// tab.type !== "aiApplications" &&
				// tab.type !== "helpDocs" &&
				// tab.type !== "skillsHub" &&
				tab.type == "openClawWebUi",
			// autoOpenDevTools: !!MAIN_WINDOW_VITE_DEV_SERVER_URL,
		});

		this.trackInitialViewLoad(view);
		this.requestMemoryCheckOnNewView();

		// Attach shortcut engine to tab view
		shortcutService.getEngine().attachToView(view, windowId, tab.id);

		this.tabViewMap.set(tab.id, view);

		// Add lifecycle handlers
		const capturedTabId = tab.id;
		const capturedWindowId = windowId;
		withLifecycleHandlers(view, {
			onDestroyed: async () => {
				// A view discarded while its tab was being closed must not run
				// business cleanup again.
				if (this.discardedViews.has(view)) {
					return;
				}

				// Prevent old view from deleting data when a new view was created by wakeTab
				const activeView = this.tabViewMap.get(capturedTabId);
				if (activeView && activeView !== view) {
					logger.info(
						`[TabService] Tab ${capturedTabId} old webContents destroyed, but a new view is already active. Skipping cleanup.`,
					);
					return;
				}

				logger.info(`Tab ${capturedTabId} webContents destroyed, cleaning up`);

				if (this.lifecycle.getState(capturedTabId) !== undefined) {
					await this.lifecycle.handleViewDestroyed(capturedTabId);
					return;
				}

				// Defensive fallback for views created before lifecycle
				// registration (or during teardown).
				const currentTab = this.tabMap.get(capturedTabId);
				if (currentTab?.isSleeping) {
					logger.info(
						`Tab ${capturedTabId} is sleeping, preserving metadata but cleaning view maps`,
					);
					this.tabViewMap.delete(capturedTabId);
					this.cleanupTabTempFiles(capturedTabId);
					return;
				}

				if (currentTab) {
					await this.performTabBusinessCleanup(currentTab);
				}
				this.removeTabMappings(capturedTabId, capturedWindowId);
				this.cleanupTabTempFiles(capturedTabId);

				logger.info(`Tab ${capturedTabId} cleanup completed`);
			},
			onWillPreventUnload: () => {
				logger.info("view will prevent unload");
			},
		});

		return view;
	}

	/**
	 * Perform business cleanup for a tab (e.g. deleting private chat data or empty threads)
	 */
	private async performTabBusinessCleanup(tab: Tab) {
		if (!tab.threadId) return;

		try {
			// Parallel query for thread and messages
			const [thread, messages] = await Promise.all([
				storageService.getItemInternal(
					"app-thread:" + tab.threadId,
				) as Promise<ThreadParmas | null>,
				storageService.getItemInternal(`app-chat-messages:${tab.threadId}`) as Promise<
					ChatMessage[] | null
				>,
			]);

			if (thread?.isPrivateChatActive || messages?.length === 0) {
				logger.debug(`[TabService] Cleaning up business data for thread ${tab.threadId}`);
				// Use unified cleanup method from ThreadStorage
				await threadStorage.cleanupThreadData(tab.threadId);
			}
		} catch (error) {
			logger.error(`[TabService] Business cleanup failed for tab ${tab.id}:`, error);
		}
	}

	private attachViewToWindow(window: BrowserWindow, view: WebContentsView) {
		window.contentView.addChildView(view);
		const { width, height } = window.getContentBounds();
		view.setBounds({
			x: 0,
			y: TITLE_BAR_HEIGHT + 1,
			width,
			height: height - TITLE_BAR_HEIGHT - 1,
		});
	}

	private async switchActiveTab(window: BrowserWindow, newActiveTabId: string) {
		const activeTabId = this.windowActiveTabId.get(window.id);
		if (!isUndefined(activeTabId)) {
			const prevView = this.tabViewMap.get(activeTabId);
			if (prevView) {
				prevView.setVisible(false);
			}
		}

		let newView = this.tabViewMap.get(newActiveTabId);

		// Check if tab needs waking
		if (!newView) {
			const tab = this.tabMap.get(newActiveTabId);
			if (tab?.isSleeping) {
				newView = await this.wakeTab(window, newActiveTabId);
				if (newView) {
					this.attachViewToWindow(window, newView);
					// Ensure it's correctly sized
					const { width, height } = window.getContentBounds();
					newView.setBounds({
						x: 0,
						y: TITLE_BAR_HEIGHT + 1,
						width,
						height: height - TITLE_BAR_HEIGHT - 1,
					});
				}
			}
		}

		if (!isUndefined(newView) && newView !== null && !newView.webContents.isDestroyed()) {
			newView.setVisible(true);
			newView.webContents.focus();
			this.windowActiveTabId.set(window.id, newActiveTabId);
			this.lifecycle.activate(newActiveTabId, window.id);

			// Update access history
			const accessInfo = this.tabAccessHistory.get(newActiveTabId) || {
				lastAccessTime: 0,
				isBusy: false,
			};
			accessInfo.lastAccessTime = Date.now();
			this.tabAccessHistory.set(newActiveTabId, accessInfo);
		} else {
			logger.warn(
				`[TabService] Cannot activate tab ${newActiveTabId} in window ${window.id}: no live view`,
			);
		}
	}

	private cleanupTabTempFiles(tabId: string) {
		const tempFiles = this.tempFileRegistry.get(tabId);
		if (tempFiles) {
			tempFiles.forEach((filePath) => {
				TempStorage.cleanupFile(filePath);
			});
			this.tempFileRegistry.delete(tabId);
		}
	}

	// ******************************* Main Process Methods ******************************* //
	getActiveTabView(windowId: number): WebContentsView | null {
		const activeTabId = this.windowActiveTabId.get(windowId);
		if (isUndefined(activeTabId)) return null;
		return this.tabViewMap.get(activeTabId) || null;
	}

	async initWindowTabs(window: BrowserWindow, tabs: Tab[]): Promise<void> {
		let activeTabView: WebContentsView | null = null;
		let activeTabId: string | null = null;
		const views: WebContentsView[] = [];

		for (const tab of tabs) {
			const tabView = await this.newWebContentsView(window.id, tab);
			if (tab.active) {
				activeTabView = tabView;
				activeTabId = tab.id;
			} else {
				this.attachViewToWindow(window, tabView);
				tabView.setVisible(false);
			}
			this.tabMap.set(tab.id, tab);
			this.tabWindowMap.set(tab.id, window.id);
			views.push(tabView);
		}

		this.windowTabView.set(window.id, views);

		if (activeTabView && activeTabId) {
			this.attachViewToWindow(window, activeTabView);
			await this.switchActiveTab(window, activeTabId);
		}

		this.scheduleWindowResize(window);
	}

	initWindowShellView(shellWindowId: number, shellView: WebContentsView) {
		this.windowShellView.set(shellWindowId, shellView);
		this.trackInitialViewLoad(shellView);
	}

	getTabById(tabId: string): Tab | undefined {
		return this.tabMap.get(tabId);
	}

	async removeWindowTabs(windowId: number) {
		const window = BrowserWindow.fromId(windowId);
		if (isNull(window)) return;

		let windowTabs: Tab[] | null = null;
		try {
			windowTabs = await tabStorage.getTabsByWindowId(windowId.toString());
		} catch (error) {
			logger.error(
				`[TabService] Failed to read persisted tabs for window ${windowId}:`,
				error,
			);
		}

		// Always clean up the in-memory tabs, even if storage lookup failed.
		const fallbackTabs: Tab[] = [];
		if (isNull(windowTabs)) {
			for (const tabId of this.listTabIdsForWindow(windowId)) {
				const tab = this.tabMap.get(tabId);
				if (tab) fallbackTabs.push(tab);
			}
		}
		const tabsToRemove = windowTabs ?? fallbackTabs;

		for (const tab of tabsToRemove) {
			try {
				await this.removeTab(window, tab.id);
			} catch (error) {
				logger.error(`[TabService] Failed to remove tab ${tab.id}:`, error);
				this.lifecycle.beginDestroy(tab.id);
				this.removeTabMappings(tab.id, windowId);
				this.cleanupTabTempFiles(tab.id);
			}
		}

		const shellView = this.windowShellView.get(windowId);
		if (!isUndefined(shellView)) {
			try {
				shellView.webContents.close();
			} catch (error) {
				logger.warn(
					`[TabService] Failed to close shell view for window ${windowId}:`,
					error,
				);
			}
			this.windowShellView.delete(windowId);
		}

		this.windowTabView.delete(windowId);
		this.windowActiveTabId.delete(windowId);
	}

	async cleanupPrivateChatData(windowId: number) {
		let windowTabs: Tab[] | null = null;
		try {
			windowTabs = await tabStorage.getTabsByWindowId(windowId.toString());
		} catch (error) {
			logger.error(`[Privacy] Failed to read tabs for window ${windowId}:`, error);
			return;
		}
		if (isNull(windowTabs)) return;

		logger.debug(`[Privacy] Cleaning up private chat data for window ${windowId}`);

		const tabsToKeep: Tab[] = [];
		const privateTabIds: string[] = [];
		let removedActiveTabIndex = -1;

		// Check each tab and delete private chat data. Failures are isolated per
		// tab so one corrupt thread cannot abort the whole privacy cleanup.
		for (let i = 0; i < windowTabs.length; i++) {
			const tab = windowTabs[i];
			let isPrivateChat = false;

			if (tab && isChatTab(tab.type) && tab.threadId) {
				try {
					const thread = (await storageService.getItemInternal(
						"app-thread:" + tab.threadId,
					)) as ThreadParmas | null;

					// If this is a private chat, delete all related data
					if (thread?.isPrivateChatActive) {
						logger.info(
							`[Privacy] Deleting private chat data for tab ${tab.id}, thread ${tab.threadId}`,
						);
						// Use complete delete method to ensure metadata is also removed
						await threadStorage.deleteThread(tab.threadId);
						isPrivateChat = true;
						privateTabIds.push(tab.id);

						// Track if we removed the active tab
						if (tab.active) {
							removedActiveTabIndex = i;
						}
					}
				} catch (error) {
					logger.error(
						`[Privacy] Failed to delete private thread ${tab.threadId}:`,
						error,
					);
				}
			}

			// Keep non-private tabs (and tabs whose cleanup failed)
			if (!isPrivateChat && tab) {
				tabsToKeep.push(tab);
			}
		}

		// Update tab storage to remove private tabs
		if (tabsToKeep.length !== windowTabs.length) {
			logger.info(
				`[Privacy] Removed ${windowTabs.length - tabsToKeep.length} private tab(s) from storage`,
			);

			// If we removed the active tab, set a new active tab
			if (removedActiveTabIndex !== -1 && tabsToKeep.length > 0) {
				logger.info(
					`[Privacy] Removed active tab at index ${removedActiveTabIndex}, reassigning active tab`,
				);

				// Clear all active flags first
				tabsToKeep.forEach((tab) => {
					tab.active = false;
				});

				// Find the appropriate tab to activate
				// Try to find the tab that was after the removed tab
				let newActiveIndex = 0;

				for (let i = 0; i < tabsToKeep.length; i++) {
					// Count how many tabs were before this one in the original list
					const originalTab = tabsToKeep[i];
					const origIndex = windowTabs.findIndex((t) => t.id === originalTab.id);

					if (origIndex > removedActiveTabIndex) {
						// This tab was after the removed tab, use it
						newActiveIndex = i;
						break;
					}

					// If we're at the last tab and haven't found one after, use the last one (the one before)
					if (i === tabsToKeep.length - 1) {
						newActiveIndex = i;
					}
				}

				tabsToKeep[newActiveIndex].active = true;
				logger.info(`[Privacy] Set tab at index ${newActiveIndex} as active`);
			}

			// If there are no tabs left, create a new default tab
			if (tabsToKeep.length === 0) {
				logger.info(`[Privacy] No tabs left, will create default tab on next launch`);
			}

			try {
				await tabStorage.updateWindowTabs(windowId.toString(), tabsToKeep);
			} catch (error) {
				logger.error(
					`[Privacy] Failed to persist remaining tabs for window ${windowId}:`,
					error,
				);
			}
		}

		// Release in-memory resources for private tabs. Their business data is
		// already deleted, so only technical cleanup is required here.
		for (const tabId of privateTabIds) {
			try {
				this.lifecycle.beginDestroy(tabId);
				this.lifecycle.completeDestroy(tabId);
				const view = this.tabViewMap.get(tabId);
				this.removeTabMappings(tabId, windowId);
				this.cleanupTabTempFiles(tabId);
				if (view && !view.webContents.isDestroyed()) {
					view.webContents.close({ waitForBeforeUnload: false });
				}
			} catch (error) {
				logger.error(`[Privacy] Failed to release resources for tab ${tabId}:`, error);
			}
		}
	}

	handleWindowResize(window: BrowserWindow) {
		const shellView = this.windowShellView.get(window.id);
		const tabViews = this.windowTabView.get(window.id);
		if (isUndefined(shellView) || isUndefined(tabViews)) return;

		const { width, height } = window.getContentBounds();
		shellView.setBounds({ x: 0, y: 0, width, height });
		tabViews.forEach((view) => {
			view.setBounds({
				x: 0,
				y: TITLE_BAR_HEIGHT + 1,
				width,
				height: height - TITLE_BAR_HEIGHT - 1,
			});
		});
	}

	async removeTab(window: BrowserWindow, tabId: string) {
		logger.info("Removing Tab --->", tabId);

		let outcome = await this.lifecycle.closeTab(tabId);
		if (outcome === "unknown") {
			// Defensive fallback for tabs that predate lifecycle registration.
			const tab = this.tabMap.get(tabId);
			this.lifecycle.register(tabId, {
				windowId: this.tabWindowMap.get(tabId) ?? window.id,
				threadId: tab?.threadId,
				isSleeping: tab?.isSleeping,
			});
			outcome = await this.lifecycle.closeTab(tabId);
		}

		if (outcome !== "unknown") return;

		// Last-resort cleanup if the orchestrator could not take ownership.
		const tab = this.tabMap.get(tabId);
		const view = this.tabViewMap.get(tabId);
		if (view && !view.webContents.isDestroyed()) {
			window.contentView.removeChildView(view);
			view.webContents.close({ waitForBeforeUnload: true });
			return;
		}
		if (tab) {
			await this.performTabBusinessCleanup(tab);
		}
		this.removeTabMappings(tabId, window.id);
		this.cleanupTabTempFiles(tabId);
	}

	async addTabToWindow(window: BrowserWindow, tab: Tab): Promise<void> {
		logger.info("Adding Tab to Window --->", tab.id, "to window", window.id);

		// Create view for the tab
		const view = await this.newWebContentsView(window.id, tab);

		// Attach view to window
		this.attachViewToWindow(window, view);

		// Add to tab map
		this.tabMap.set(tab.id, tab);
		this.tabWindowMap.set(tab.id, window.id);

		// Add to window's view list
		const windowViews = this.windowTabView.get(window.id) || [];
		if (!windowViews.includes(view)) {
			windowViews.push(view);
			this.windowTabView.set(window.id, windowViews);
		}

		// Switch to this tab
		await this.switchActiveTab(window, tab.id);

		this.scheduleWindowResize(window);
	}

	/**
	 * Transfer a tab from one window to another while preserving the WebContentsView
	 */
	async transferTabToWindow(
		_fromWindow: BrowserWindow,
		toWindow: BrowserWindow,
		tabId: string,
		tab: Tab,
	): Promise<void> {
		logger.info(`Transferring Tab ${tabId} to window ${toWindow.id}`);

		const view = this.tabViewMap.get(tabId);
		if (isUndefined(view)) return;

		this.tabMap.set(tabId, tab);
		await this.lifecycle.transfer(tabId, toWindow.id);

		// Switch to this tab in target window
		await this.switchActiveTab(toWindow, tabId);
	}

	async focusTabInWindow(window: BrowserWindow, tabId: string): Promise<void> {
		if (window.isDestroyed()) return;

		const view = this.tabViewMap.get(tabId);

		if (isUndefined(view)) {
			// Tab might be sleeping, try to wake via switchActiveTab
			const tab = this.tabMap.get(tabId);
			if (tab?.isSleeping) {
				await this.switchActiveTab(window, tabId);
			}
			return;
		}

		// Ensure the view is attached to the window and visible
		if (view.webContents.isDestroyed()) {
			this.tabViewMap.delete(tabId);
			this.tabMap.delete(tabId);
			return;
		}

		window.contentView.removeChildView(view);
		window.contentView.addChildView(view);

		await this.switchActiveTab(window, tabId);

		view.webContents.focus();
	}

	/**
	 * Create a tab for an existing thread (internal method for window-service)
	 * @returns Tab ID if successful, null otherwise
	 */
	async createTabForExistingThread(
		targetWindow: BrowserWindow,
		threadId: string,
		title: string = "Chat",
		type: TabType = "chat",
		active: boolean = true,
	): Promise<{ tabId: string | null }> {
		// Try to resurrect pending tab first
		const resurrectedTab = await this.resurrectTab(targetWindow, threadId);
		if (resurrectedTab) {
			return { tabId: resurrectedTab.id };
		}

		if (this.isTabLimitReached(targetWindow.id)) return { tabId: null };

		const windowId = targetWindow.id.toString();

		const { getHref } = getTabConfig(type);
		const newTabId = nanoid();
		const newTab: Tab = {
			id: newTabId,
			title,
			href: getHref(newTabId),
			type,
			active,
			threadId,
		};

		const view = await this.newWebContentsView(targetWindow.id, newTab);
		this.attachViewToWindow(targetWindow, view);
		await this.switchActiveTab(targetWindow, newTab.id);

		this.tabMap.set(newTab.id, newTab);
		this.tabWindowMap.set(newTab.id, targetWindow.id);

		const windowViews = this.windowTabView.get(targetWindow.id) || [];
		if (!windowViews.includes(view)) {
			windowViews.push(view);
			this.windowTabView.set(targetWindow.id, windowViews);
		}

		this.scheduleWindowResize(targetWindow);

		// Add new tab to storage
		const finalTabState = await tabStorage.getItemInternal("tab-bar-state");
		if (!isNull(finalTabState)) {
			const currentTabs = finalTabState[windowId]?.tabs || [];
			const updatedTabs = active
				? [...currentTabs.map((t) => ({ ...t, active: false })), newTab]
				: [...currentTabs, newTab];
			finalTabState[windowId] = { tabs: updatedTabs };
			await tabStorage.setItemInternal("tab-bar-state", finalTabState);
			logger.info(
				`[TabService] Created tab ${newTabId} for thread ${threadId} in window ${windowId}`,
			);
		}

		return { tabId: newTabId };
	}

	/**
	 * Create a tab for an external URL (internal method for window-service)
	 * @returns Tab ID if successful, null otherwise
	 */
	async createTabForUrl(
		targetWindow: BrowserWindow,
		title: string = "New Tab",
		type: TabType = "aiApplications",
		href: string,
		active: boolean = true,
	): Promise<{ tabId: string | null }> {
		if (this.isTabLimitReached(targetWindow.id)) return { tabId: null };

		const windowId = targetWindow.id.toString();

		const newTabId = nanoid();
		const newThreadId = nanoid();
		const newTab: Tab = {
			id: newTabId,
			title,
			href,
			type,
			active,
			threadId: newThreadId,
		};

		const view = await this.newWebContentsView(targetWindow.id, newTab);
		this.attachViewToWindow(targetWindow, view);
		await this.switchActiveTab(targetWindow, newTab.id);

		this.tabMap.set(newTab.id, newTab);
		this.tabWindowMap.set(newTab.id, targetWindow.id);

		const windowViews = this.windowTabView.get(targetWindow.id) || [];
		if (!windowViews.includes(view)) {
			windowViews.push(view);
			this.windowTabView.set(targetWindow.id, windowViews);
		}

		this.scheduleWindowResize(targetWindow);

		// Add new tab to storage
		const finalTabState = await tabStorage.getItemInternal("tab-bar-state");
		if (!isNull(finalTabState)) {
			const currentTabs = finalTabState[windowId]?.tabs || [];
			const updatedTabs = active
				? [...currentTabs.map((t) => ({ ...t, active: false })), newTab]
				: [...currentTabs, newTab];
			finalTabState[windowId] = { tabs: updatedTabs };
			await tabStorage.setItemInternal("tab-bar-state", finalTabState);
			logger.info(
				`[TabService] Created tab ${newTabId} (${type}, ${href}) in window ${windowId}`,
			);
		}

		return { tabId: newTabId };
	}

	// ******************************* IPC Methods ******************************* //
	async handleNewTabWithThread(
		event: IpcMainInvokeEvent,
		threadId: string,
		title: string = "Chat",
		type: TabType = "chat",
		active: boolean = true,
		initialSearchQuery?: string,
		initialSearchResultIds?: string[],
	): Promise<string | null> {
		const window = BrowserWindow.fromWebContents(event.sender);
		if (isNull(window)) return null;
		if (this.isTabLimitReached(window.id)) return null;

		// Try to resurrect pending tab first
		const resurrectedTab = await this.resurrectTab(window, threadId);
		if (resurrectedTab) {
			return stringify(resurrectedTab);
		}

		// ========== CHECK: Prevent duplicate tabs for the same thread ==========
		const windowId = window.id.toString();
		const tabState = await tabStorage.getItemInternal("tab-bar-state");

		logger.info(
			`[TabService] handleNewTabWithThread: threadId=${threadId}, windowId=${windowId}`,
		);
		logger.info(`[TabService] Current tabState windows:`, Object.keys(tabState || {}));
		logger.debug(`[TabService] tabViewMap size:`, this.tabViewMap.size);

		if (!isNull(tabState)) {
			// Check in ALL windows, not just current window
			for (const [wId, wData] of Object.entries(tabState)) {
				const existingTab = wData.tabs.find((t) => t.threadId === threadId);
				if (existingTab) {
					logger.info(
						`[TabService] Found existing tab ${existingTab.id} for thread ${threadId} in window ${wId}`,
					);

					// Check if the tab's view still exists
					const existingView = this.tabViewMap.get(existingTab.id);
					logger.info(
						`[TabService] View exists for tab ${existingTab.id}:`,
						!!existingView,
					);

					if (existingView) {
						// View exists - activate it
						if (wId === windowId) {
							// Same window
							logger.info(
								`[TabService] Tab for thread ${threadId} already exists in current window, activating it`,
							);
							const updatedTabs = tabState[wId].tabs.map((t) => ({
								...t,
								active: t.id === existingTab.id,
							}));
							tabState[wId] = { tabs: updatedTabs };
							await tabStorage.setItemInternal("tab-bar-state", tabState);
							await this.focusTabInWindow(window, existingTab.id);
							return stringify(existingTab);
						} else {
							// Different window - this shouldn't happen in normal flow
							logger.info(
								`[TabService] Tab for thread ${threadId} exists in window ${wId}, but called from window ${windowId}. Allowing duplicate tab creation.`,
							);
							// Let it create a new tab in current window
							// The old tab will remain in the other window
							break;
						}
					} else {
						// View doesn't exist (was destroyed) - cleanup storage and create new tab
						logger.info(
							`[TabService] Tab ${existingTab.id} for thread ${threadId} exists in storage but view is destroyed, cleaning up`,
						);
						// Remove the orphaned tab from storage
						const cleanedTabs = tabState[wId].tabs.filter(
							(t) => t.id !== existingTab.id,
						);
						tabState[wId] = { tabs: cleanedTabs };
						await tabStorage.setItemInternal("tab-bar-state", tabState);
						logger.info(
							`[TabService] Cleaned orphaned tab from window ${wId}, will create new tab`,
						);
						// Continue to create new tab
						break;
					}
				}
			}
		}

		logger.info(`[TabService] No duplicate found, creating new tab for thread ${threadId}`);
		// ========================================================================

		const { getHref } = getTabConfig(type);
		const newTabId = nanoid();
		const newTab: Tab = {
			id: newTabId,
			title,
			href: getHref(newTabId),
			type,
			active,
			threadId,
			...(initialSearchQuery ? { initialSearchQuery } : {}),
			...(initialSearchResultIds?.length ? { initialSearchResultIds } : {}),
		};

		const view = await this.newWebContentsView(window.id, newTab);
		this.attachViewToWindow(window, view);
		await this.switchActiveTab(window, newTab.id);

		this.tabMap.set(newTab.id, newTab);
		this.tabWindowMap.set(newTab.id, window.id);

		const windowViews = this.windowTabView.get(window.id) || [];
		if (!windowViews.includes(view)) {
			windowViews.push(view);
			this.windowTabView.set(window.id, windowViews);
		}

		this.scheduleWindowResize(window);

		// ========== ATOMIC UPDATE: Add new tab to storage ==========
		// Reuse windowId variable, re-fetch tabState to get latest
		const finalTabState = await tabStorage.getItemInternal("tab-bar-state");
		if (!isNull(finalTabState)) {
			const currentTabs = finalTabState[windowId]?.tabs || [];
			const updatedTabs = active
				? [...currentTabs.map((t) => ({ ...t, active: false })), newTab]
				: [...currentTabs, newTab];
			finalTabState[windowId] = { tabs: updatedTabs };
			await tabStorage.setItemInternal("tab-bar-state", finalTabState);
			logger.debug(`[TabService] Added new tab ${newTabId} to window ${windowId} storage`);
		}
		// ===========================================================

		return stringify(newTab);
	}

	async handleNewTab(
		event: IpcMainInvokeEvent,
		title: string = "New Chat",
		type: TabType = "chat",
		active: boolean = true,
		href?: string,
		content?: string,
		previewId?: string,
	): Promise<string | null> {
		const window = BrowserWindow.fromWebContents(event.sender);
		if (isNull(window)) return null;
		if (this.isTabLimitReached(window.id)) return null;

		const { title: tabTitle, getHref } = getTabConfig(type);
		const newTabId = nanoid();
		const newThreadId = nanoid();
		const newTab: Tab = {
			id: newTabId,
			title: title ?? tabTitle,
			href: href ?? getHref(newTabId),
			type,
			active,
			threadId: newThreadId,
			...(content && { content }), // Add content if provided
			...(previewId && { previewId }), // Add previewId if provided
		};

		if (isChatTab(type)) {
			const [newSessionModel, latestUsedModel, apiKeyHash] = await Promise.all([
				storageService.getItemInternal("PreferencesSettingsStorage:state"),
				sessionStorage.getLatestUsedModel(),
				providerStorage.get302AIApiKeyHash(),
			]);
			const preferencesSettings = newSessionModel as unknown as {
				newSessionModel?: ThreadParmas["selectedModel"];
				vibeNewSessionModel?: ThreadParmas["selectedModel"];
			} | null;

			const generalSettings = (await storageService.getItemInternal(
				"GeneralSettingsStorage:state",
			)) as unknown as { privacyAutoInherit?: boolean } | null;

			// Get current active tab's privacy state if privacyAutoInherit is enabled
			let inheritedPrivacyState = false;
			if (generalSettings?.privacyAutoInherit) {
				const activeTabId = this.windowActiveTabId.get(window.id);
				if (activeTabId) {
					const activeTab = this.tabMap.get(activeTabId);
					if (activeTab?.threadId) {
						const activeThread = (await storageService.getItemInternal(
							"app-thread:" + activeTab.threadId,
						)) as ThreadParmas | null;
						if (activeThread) {
							inheritedPrivacyState = activeThread.isPrivateChatActive;
						}
					}
				}
			}

			// ========== CHECK: Inherit Code Agent config from active tab ==========
			let shouldInheritCodeAgent = false;
			let inheritedCodeAgentConfig: CodeAgentConfigMetadata | null = null;
			let inheritedClaudeCodeState: CodeAgentMetadata | null = null;

			const activeTabId = this.windowActiveTabId.get(window.id);
			logger.info(
				`[TabService] handleNewTab - windowId: ${window.id}, activeTabId: ${activeTabId}`,
			);

			if (activeTabId) {
				const activeTab = this.tabMap.get(activeTabId);
				logger.info(`[TabService] Active tab found:`, {
					tabId: activeTabId,
					threadId: activeTab?.threadId,
					type: activeTab?.type,
				});

				if (activeTab?.threadId) {
					const activeCodeAgentConfig = (await storageService.getItemInternal(
						"CodeAgentStorage:code-agent-config-state-" + activeTab.threadId,
					)) as CodeAgentConfigMetadata | null;

					logger.info(
						`[TabService] Active tab Code Agent config:`,
						activeCodeAgentConfig,
					);

					if (activeCodeAgentConfig?.enabled) {
						shouldInheritCodeAgent = true;
						inheritedCodeAgentConfig = activeCodeAgentConfig;

						// Also read claude-code-agent-state for sandbox info
						const activeClaudeCodeState = (await storageService.getItemInternal(
							"CodeAgentStorage:claude-code-agent-state-" + activeTab.threadId,
						)) as CodeAgentMetadata | null;

						if (activeClaudeCodeState) {
							inheritedClaudeCodeState = activeClaudeCodeState;
							logger.info(`[TabService] Active tab Claude Code state:`, {
								sandboxId: activeClaudeCodeState.sandboxId,
								model: activeClaudeCodeState.model,
								hasSkills: !!activeClaudeCodeState.skills,
							});
						}

						logger.info(
							`[TabService] ✅ Will inherit Code Agent config (type: ${activeCodeAgentConfig.type})`,
						);
					} else {
						logger.info(
							`[TabService] ❌ Active tab Code Agent NOT enabled (enabled: ${activeCodeAgentConfig?.enabled})`,
						);
					}
				} else {
					logger.info(`[TabService] ❌ Active tab has no threadId`);
				}
			} else {
				logger.info(`[TabService] ❌ No active tab found in window ${window.id}`);
			}

			// If inheriting Code Agent, create config for new tab
			if (shouldInheritCodeAgent && inheritedCodeAgentConfig) {
				const newCodeAgentConfig: CodeAgentConfigMetadata = {
					enabled: true,
					threadId: newThreadId,
					type: inheritedCodeAgentConfig.type,
					currentAgentId: inheritedCodeAgentConfig.currentAgentId || "claude-code",
					codingAgentId: inheritedCodeAgentConfig.codingAgentId || "claude-code",
					isDeleted: false,
				};
				logger.info(
					`[TabService] Saving Code Agent config BEFORE creating view for thread ${newThreadId}`,
				);
				await storageService.setItemInternal(
					"CodeAgentStorage:code-agent-config-state-" + newThreadId,
					newCodeAgentConfig,
				);
				logger.info(
					`[TabService] Code Agent config saved successfully (enabled: true, type: ${newCodeAgentConfig.type})`,
				);

				// Also create claude-code-agent-state to inherit sandbox info
				if (inheritedClaudeCodeState) {
					const inheritedSandboxId = inheritedClaudeCodeState.sandboxId;
					const inheritedType = inheritedCodeAgentConfig.type;

					// Smart sandboxId assignment: mimic the logic of clicking "Apply" button
					// - For local mode: sandboxId should be "local"
					// - For cloud mode: sandboxId should be "cloud"
					// - For remote mode: use inherited sandboxId (or empty if not set yet)
					const newSandboxId =
						inheritedSandboxId ||
						(inheritedType === "local"
							? "local"
							: inheritedType === "cloud"
								? "cloud"
								: "");

					const newClaudeCodeState = {
						model: inheritedClaudeCodeState.model || "[REDACTED]",
						currentWorkspacePath: "", // Don't inherit - each tab should be independent
						variables: inheritedClaudeCodeState.variables || [],
						currentSessionId: "", // Don't inherit - create new session on first message
						sandboxId: newSandboxId, // Use smart default based on type
						sandboxRemark: inheritedClaudeCodeState.sandboxRemark || "",
						skills: inheritedClaudeCodeState.skills || [],
						thinkingBudget: inheritedClaudeCodeState.thinkingBudget || "off",
						isManualNote: inheritedClaudeCodeState.isManualNote || false,
						inPlanMode: inheritedClaudeCodeState.inPlanMode || false,
					};

					logger.info(
						`[TabService] Saving Claude Code state for new thread (sandboxId: ${newSandboxId}, type: ${inheritedType})`,
					);
					await storageService.setItemInternal(
						"CodeAgentStorage:claude-code-agent-state-" + newThreadId,
						newClaudeCodeState,
					);
					logger.info(`[TabService] Claude Code state saved successfully`);
				}
			} else {
				logger.info(
					`[TabService] NOT inheriting Code Agent config (shouldInherit: ${shouldInheritCodeAgent})`,
				);
			}
			// ========================================================================

			// Select appropriate model based on Code Agent state
			const selectedModel = shouldInheritCodeAgent
				? (preferencesSettings?.vibeNewSessionModel ?? latestUsedModel)
				: (preferencesSettings?.newSessionModel ?? latestUsedModel);

			const newThread: ThreadParmas = {
				id: newThreadId,
				title: title,
				temperature: null,
				topP: null,
				frequencyPenalty: null,
				presencePenalty: null,
				maxTokens: null,
				inputValue: "",
				attachments: [],
				mcpServers: [],
				mcpServerIds: [],
				isThinkingActive: false,
				isOnlineSearchActive: false,
				isOCRActive: false,
				isMCPActive: false,
				selectedModel: selectedModel,
				isPrivateChatActive: inheritedPrivacyState,
				reasoningEffort: "off",
				updatedAt: new Date(),
				apiKeyHash, // Track which API key was used when creating this thread
			};
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const newMessages: any = [];
			await storageService.setItemInternal("app-thread:" + newTab.threadId, newThread);
			await storageService.setItemInternal(
				"app-chat-messages:" + newTab.threadId,
				newMessages,
			);
		}

		const view = await this.newWebContentsView(window.id, newTab);
		this.attachViewToWindow(window, view);
		await this.switchActiveTab(window, newTab.id);

		this.tabMap.set(newTab.id, newTab);
		this.tabWindowMap.set(newTab.id, window.id);

		const windowViews = this.windowTabView.get(window.id) || [];
		if (!windowViews.includes(view)) {
			windowViews.push(view);
			this.windowTabView.set(window.id, windowViews);
		}

		this.scheduleWindowResize(window);

		// ========== ATOMIC UPDATE: Add new tab to storage ==========
		const windowId = window.id.toString();
		const tabState = await tabStorage.getItemInternal("tab-bar-state");
		if (!isNull(tabState)) {
			const currentTabs = tabState[windowId]?.tabs || [];
			const updatedTabs = active
				? [...currentTabs.map((t) => ({ ...t, active: false })), newTab]
				: [...currentTabs, newTab];
			tabState[windowId] = { tabs: updatedTabs };
			await tabStorage.setItemInternal("tab-bar-state", tabState);
			logger.debug(`[TabService] Added new tab ${newTabId} to window ${windowId} storage`);
		}
		// ===========================================================

		return stringify(newTab);
	}

	async handleActivateTab(event: IpcMainInvokeEvent, tabId: string) {
		const tab = this.tabMap.get(tabId);
		if (!tab) return;

		const view = this.tabViewMap.get(tabId);
		// If view is missing and not sleeping, something is wrong
		if (isUndefined(view) && !tab.isSleeping) return;

		const callerWindow = BrowserWindow.fromWebContents(event.sender);
		if (isNull(callerWindow)) return;

		// Find which window this tab belongs to (based on view location)
		const tabWindow = this.findWindowForTab(tabId);
		if (isNull(tabWindow)) {
			logger.error(`[TabService] Cannot find window for tab ${tabId}`);
			return;
		}

		// If tab is in a different window, focus that window instead
		if (tabWindow.id !== callerWindow.id) {
			logger.info(
				`[TabService] Tab ${tabId} is in window ${tabWindow.id}, but called from window ${callerWindow.id}. Focusing target window instead.`,
			);
			// Focus the correct window and activate the tab
			await this.focusTabInWindow(tabWindow, tabId);

			// Update storage
			const targetWindowId = tabWindow.id.toString();
			const tabState = await tabStorage.getItemInternal("tab-bar-state");
			if (!isNull(tabState) && tabState[targetWindowId]) {
				const updatedTabs = tabState[targetWindowId].tabs.map((t) => ({
					...t,
					active: t.id === tabId,
				}));
				tabState[targetWindowId] = { tabs: updatedTabs };
				await tabStorage.setItemInternal("tab-bar-state", tabState);
				logger.info(
					`[TabService] Activated tab ${tabId} in window ${targetWindowId} (cross-window)`,
				);
			}

			// Focus the window
			if (tabWindow.isMinimized()) tabWindow.restore();
			if (!tabWindow.isVisible()) tabWindow.show();
			tabWindow.focus();

			return;
		}

		// Tab is in the correct window, activate it
		if (view) {
			callerWindow.contentView.removeChildView(view);
			callerWindow.contentView.addChildView(view);
		}
		await this.switchActiveTab(callerWindow, tabId);

		// ========== ATOMIC UPDATE: Update active state in storage ==========
		const windowId = callerWindow.id.toString();
		const tabState = await tabStorage.getItemInternal("tab-bar-state");
		if (!isNull(tabState) && tabState[windowId]) {
			const updatedTabs = tabState[windowId].tabs.map((t) => ({
				...t,
				active: t.id === tabId,
			}));
			tabState[windowId] = { tabs: updatedTabs };
			await tabStorage.setItemInternal("tab-bar-state", tabState);
			logger.info(`[TabService] Activated tab ${tabId} in window ${windowId} storage`);
		}
		// ================================================================
	}

	private findWindowForTab(tabId: string): BrowserWindow | null {
		const windowId = this.tabWindowMap.get(tabId);
		if (isUndefined(windowId)) return null;
		const window = BrowserWindow.fromId(windowId);
		return window && !window.isDestroyed() ? window : null;
	}

	/**
	 * Check if the tab limit has been reached for a given window.
	 * Uses in-memory windowTabView for zero I/O cost.
	 */
	private isTabLimitReached(windowId: number): boolean {
		const views = this.windowTabView.get(windowId) || [];
		if (views.length >= MAX_TABS_PER_WINDOW) {
			logger.warn(
				`[TabService] Tab limit (${MAX_TABS_PER_WINDOW}) reached for window ${windowId}`,
			);
			return true;
		}
		return false;
	}

	async getActiveTab(event: IpcMainInvokeEvent): Promise<Tab | null> {
		const window = BrowserWindow.fromWebContents(event.sender);
		if (isNull(window)) return null;
		const [tabs, activeTabId] = await Promise.all([
			tabStorage.getTabsByWindowId(window.id.toString()),
			tabStorage.getActiveTabId(window.id.toString()),
		]);

		if (isNull(tabs) || isNull(activeTabId)) return null;

		const tab = tabs.find((tab) => tab.id === activeTabId);
		if (isUndefined(tab)) return null;

		return tab;
	}

	async getAllTabsForCurrentWindow(event: IpcMainInvokeEvent): Promise<Tab[] | null> {
		const window = BrowserWindow.fromWebContents(event.sender);
		if (isNull(window)) return null;
		const result = await tabStorage.getTabsByWindowId(window.id.toString());
		return result;
	}

	async getAllTabs(_event: IpcMainInvokeEvent): Promise<Tab[] | null> {
		return (await tabStorage.getAllTabs()) ?? [];
	}

	async handleTabClose(event: IpcMainInvokeEvent, tabId: string, newActiveTabId: string | null) {
		const window = BrowserWindow.fromWebContents(event.sender);
		if (isNull(window)) return;

		const view = this.tabViewMap.get(tabId);
		if (isUndefined(view)) {
			// Tab might be sleeping, still need to remove it from maps and potentially cleanup
			const tab = this.tabMap.get(tabId);
			if (tab) {
				await this.removeTab(window, tabId);
			}
			return;
		}

		if (newActiveTabId && this.windowActiveTabId.get(window.id) === tabId) {
			await this.switchActiveTab(window, newActiveTabId);
		}

		// Business cleanup (private chat data) handled automatically in onDestroyed or explicitly if sleeping
		await this.removeTab(window, tabId);
	}

	async handleTabCloseOthers(event: IpcMainInvokeEvent, tabId: string, tabIdsToClose: string[]) {
		const window = BrowserWindow.fromWebContents(event.sender);
		if (isNull(window)) return;

		await this.switchActiveTab(window, tabId);

		// Business cleanup (private chat data) handled automatically in onDestroyed or explicitly if sleeping
		for (const tabIdToClose of tabIdsToClose) {
			await this.removeTab(window, tabIdToClose);
		}
	}

	async handleTabCloseOffside(
		event: IpcMainInvokeEvent,
		tabId: string,
		tabIdsToClose: string[],
		_remainingTabIds: string[],
		shouldSwitchActive: boolean,
	) {
		const window = BrowserWindow.fromWebContents(event.sender);
		if (isNull(window)) return;

		if (shouldSwitchActive) {
			await this.switchActiveTab(window, tabId);
		}

		// Business cleanup (private chat data) handled automatically in onDestroyed or explicitly if sleeping
		for (const tabIdToClose of tabIdsToClose) {
			await this.removeTab(window, tabIdToClose);
		}
	}

	async handleShellViewLevel(event: IpcMainInvokeEvent, up: boolean) {
		const window = BrowserWindow.fromWebContents(event.sender);
		if (isNull(window)) return;
		const shellView = this.windowShellView.get(window.id);
		if (isUndefined(shellView)) return;

		const handleShellViewLevel = (view: WebContentsView) => {
			if (!isMac) {
				window.contentView.removeChildView(view);
			}
			window.contentView.addChildView(view);
			view.webContents.focus();
		};

		if (up) {
			handleShellViewLevel(shellView);
		} else {
			const activeTabId = this.windowActiveTabId.get(window.id);
			if (isUndefined(activeTabId)) return;
			const activeTabView = this.tabViewMap.get(activeTabId);
			if (isUndefined(activeTabView)) return;

			handleShellViewLevel(activeTabView);
		}
	}

	// ******************************* Shortcut Helper Methods ******************************* //
	getWindowTabs(windowId: number): Map<string, Tab> {
		const tabs = new Map<string, Tab>();
		for (const tabId of this.listTabIdsForWindow(windowId)) {
			const tab = this.tabMap.get(tabId);
			if (tab) tabs.set(tabId, tab);
		}
		return tabs;
	}

	private listTabIdsForWindow(windowId: number): string[] {
		const ids = new Set<string>();
		const views = this.windowTabView.get(windowId) ?? [];
		for (const [tabId, view] of this.tabViewMap.entries()) {
			if (views.includes(view)) ids.add(tabId);
		}
		for (const [tabId, ownerWindowId] of this.tabWindowMap.entries()) {
			if (ownerWindowId === windowId) ids.add(tabId);
		}
		return [...ids];
	}

	getActiveTabId(windowId: number): string | undefined {
		return this.windowActiveTabId.get(windowId);
	}

	getTabView(tabId: string): WebContentsView | undefined {
		return this.tabViewMap.get(tabId);
	}

	getShellView(windowId: number): WebContentsView | undefined {
		return this.windowShellView.get(windowId);
	}

	async selectTab(windowId: number, tabId: string): Promise<void> {
		const window = BrowserWindow.fromId(windowId);
		if (!window) return;
		await this.switchActiveTab(window, tabId);
	}

	/**
	 * Replace the current tab's thread content with a new thread
	 * This recreates the WebContentsView with new thread data
	 */
	async replaceTabContent(
		event: IpcMainInvokeEvent,
		tabId: string,
		newThreadId: string,
	): Promise<boolean> {
		logger.info(`[replaceTabContent] Replacing tab ${tabId} with thread ${newThreadId}`);

		const window = BrowserWindow.fromWebContents(event.sender);
		if (isNull(window)) {
			logger.error("Window not found");
			return false;
		}

		const oldView = this.tabViewMap.get(tabId);
		if (isUndefined(oldView) || oldView.webContents.isDestroyed()) {
			logger.error("View not found or destroyed");
			return false;
		}

		try {
			const threadData = await storageService.getItemInternal("app-thread:" + newThreadId);

			if (!threadData || typeof threadData !== "object" || !("title" in threadData)) {
				logger.error(`[replaceTabContent] Thread ${newThreadId} not found in storage`);
				return false;
			}

			const currentTab = this.tabMap.get(tabId);
			if (isUndefined(currentTab)) {
				logger.error("Current tab not found in tabMap");
				return false;
			}

			const updatedTab = {
				...currentTab,
				threadId: newThreadId,
				title: threadData.title as string,
			};

			window.contentView.removeChildView(oldView);

			// This is an intentional view replacement, not a tab close. Mark
			// the old view so its destroyed handler does not delete the tab's
			// metadata or business data.
			this.discardedViews.add(oldView);
			oldView.webContents.close({ waitForBeforeUnload: false });

			const newView = await this.newWebContentsView(window.id, updatedTab);

			this.tabMap.set(tabId, updatedTab);
			this.tabWindowMap.set(tabId, window.id);

			const windowViews = this.windowTabView.get(window.id);
			if (!isUndefined(windowViews)) {
				const viewIndex = windowViews.indexOf(oldView);
				if (viewIndex !== -1) {
					windowViews[viewIndex] = newView;
				} else {
					windowViews.push(newView);
				}
			}

			this.attachViewToWindow(window, newView);
			await this.switchActiveTab(window, tabId);

			return true;
		} catch (error) {
			logger.error(`[replaceTabContent] Failed to replace tab content:`, error);
			return false;
		}
	}

	/**
	 * Clear messages for a specific tab by reloading its WebContentsView
	 */
	async handleClearTabMessages(
		_event: IpcMainInvokeEvent,
		tabId: string,
		threadId: string,
	): Promise<boolean> {
		logger.info(
			`[handleClearTabMessages] Clearing messages for tab ${tabId}, thread ${threadId}`,
		);

		try {
			// Clear messages in storage
			await storageService.setItemInternal(`app-chat-messages:${threadId}`, []);

			// Get the tab's WebContentsView
			const view = this.tabViewMap.get(tabId);
			if (isUndefined(view) || view.webContents.isDestroyed()) {
				logger.warn(
					`[handleClearTabMessages] View not found or destroyed for tab ${tabId}`,
				);
				return true; // Storage was cleared, which is the main goal
			}

			// Send a message to the tab to clear its in-memory state
			view.webContents.send("tab:clear-messages", { tabId, threadId });

			return true;
		} catch (error) {
			logger.error(`[handleClearTabMessages] Failed to clear messages:`, error);
			return false;
		}
	}

	/**
	 * Generate title for a specific tab
	 */
	async handleGenerateTabTitle(
		_event: IpcMainInvokeEvent,
		tabId: string,
		threadId: string,
	): Promise<boolean> {
		logger.info(
			`[handleGenerateTabTitle] Generating title for tab ${tabId}, thread ${threadId}`,
		);

		try {
			// Get the tab's WebContentsView
			const view = this.tabViewMap.get(tabId);
			if (isUndefined(view) || view.webContents.isDestroyed()) {
				logger.warn(
					`[handleGenerateTabTitle] View not found or destroyed for tab ${tabId}`,
				);
				return false;
			}

			// Send a message to the tab to generate title
			view.webContents.send("tab:generate-title", { tabId, threadId });

			return true;
		} catch (error) {
			logger.error(`[handleGenerateTabTitle] Failed to generate title:`, error);
			return false;
		}
	}

	/**
	 * Trigger create skill summary in the chat
	 */
	async triggerCreateSkillSummary(
		_event: IpcMainInvokeEvent,
		threadId: string,
	): Promise<boolean> {
		logger.debug(`[triggerCreateSkillSummary] Triggering summary for thread ${threadId}`);

		try {
			// Find the tab with matching threadId
			let targetView: WebContentsView | undefined;

			for (const [tabId, tab] of this.tabMap.entries()) {
				if (tab.threadId === threadId) {
					targetView = this.tabViewMap.get(tabId);
					break;
				}
			}

			if (isUndefined(targetView) || targetView.webContents.isDestroyed()) {
				logger.warn(
					`[triggerCreateSkillSummary] View not found or destroyed for thread ${threadId}`,
				);
				return false;
			}

			// Send a message to the tab
			targetView.webContents.send("tab:create-skill-summary", { threadId });

			return true;
		} catch (error) {
			logger.error(`[triggerCreateSkillSummary] Failed to trigger summary:`, error);
			return false;
		}
	}

	/**
	 * Notify sandbox created event to the tab associated with the given threadId
	 */
	notifySandboxCreated(threadId: string, sandboxId: string): void {
		logger.info(
			`[TabService] Notifying sandbox created: threadId=${threadId}, sandboxId=${sandboxId}`,
		);

		// Find the tab with matching threadId
		let targetView: WebContentsView | undefined;
		for (const [tabId, tab] of this.tabMap.entries()) {
			if (tab.threadId === threadId) {
				targetView = this.tabViewMap.get(tabId);
				break;
			}
		}

		if (targetView && !targetView.webContents.isDestroyed()) {
			targetView.webContents.send("code-agent:sandbox-created", {
				threadId,
				sandboxId,
			});
			logger.info(`[TabService] Sandbox created event sent to tab with threadId=${threadId}`);
		} else {
			logger.warn(`[TabService] Could not find active tab for threadId=${threadId}`);
		}
	}
}

export const tabService = new TabService();
