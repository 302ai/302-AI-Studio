import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
	dialog: { showOpenDialog: vi.fn() },
}));

vi.mock("../storage-service", () => ({
	storageService: {
		getItemInternal: vi.fn(async () => null),
		setItemInternal: vi.fn(async () => {}),
	},
}));

import {
	convertActionName,
	formatCitations,
	importLegacyData,
	normalizeLegacyData,
	parseContentToParts,
	type LegacyImportStorage,
} from "./legacy-import";

const makeStorage = (initial: Record<string, unknown> = {}) => {
	const values = new Map<string, unknown>(Object.entries(initial));
	const storage: LegacyImportStorage = {
		getItemInternal: async (key) => values.get(key) ?? null,
		setItemInternal: async (key, value) => {
			values.set(key, value);
		},
	};
	return { storage, values };
};

const baseData = () => ({
	providers: [
		{
			id: "p1",
			name: "Custom Provider",
			apiType: "openai-compatible",
			apiKey: "sk-test",
			baseUrl: "https://example.test/v1",
			enabled: true,
			custom: true,
		},
	],
	models: [
		{
			id: "m1",
			name: "model-1",
			remark: "Model One",
			providerId: "p1",
			capabilities: ["text"],
			enabled: true,
		},
	],
	threads: [
		{
			id: "t1",
			title: "Thread 1",
			modelId: "m1",
			updatedAt: "2024-01-01T00:00:00.000Z",
			collected: true,
		},
	],
	threadMcpServers: [],
	messages: [
		{
			id: "msg1",
			threadId: "t1",
			role: "assistant",
			orderSeq: 1,
			content: "before<thinking>reason [1] https://example.test</thinking>after",
			createdAt: "2024-01-01T00:00:00.000Z",
			metadata: {},
		},
	],
	attachments: [],
	mcpServers: [],
	settings: [{ language: "en", autoUpdate: true }],
	shortcuts: [{ action: "new-chat", keys: ["CmdOrCtrl+N"], order: 1 }],
});

describe("normalizeLegacyData", () => {
	it("accepts the wrapped legacy shape", () => {
		const normalized = normalizeLegacyData({ data: baseData() });
		expect(normalized?.data.providers).toHaveLength(1);
		expect(normalized?.data.threads).toHaveLength(1);
	});

	it("accepts the flat historical shape", () => {
		const normalized = normalizeLegacyData(baseData());
		expect(normalized?.data.models[0].name).toBe("model-1");
	});

	it("fills optional collections and filters malformed entries", () => {
		const normalized = normalizeLegacyData({
			data: {
				providers: [null, "bad", { id: "p1" }],
				models: [{ id: "m1" }],
				threads: [],
				settings: { language: "zh" },
			},
		});

		expect(normalized?.data.providers).toEqual([{ id: "p1" }]);
		expect(normalized?.data.mcpServers).toEqual([]);
		expect(normalized?.data.settings).toEqual([{ language: "zh" }]);
	});

	it("rejects missing required collections", () => {
		expect(normalizeLegacyData(null)).toBeNull();
		expect(normalizeLegacyData({ data: { providers: [], models: [] } })).toBeNull();
		expect(
			normalizeLegacyData({ data: { providers: "x", models: [], threads: [] } }),
		).toBeNull();
	});
});

describe("legacy content parsing", () => {
	it("converts citation lines to markdown list items", () => {
		expect(formatCitations("answer\n[1] https://example.test")).toBe(
			"answer\n\n- [1] https://example.test",
		);
	});

	it("extracts think/reason tags into reasoning parts", () => {
		const parts = parseContentToParts(
			"before<thinking>[1] https://example.test</thinking>after",
		);

		expect(parts).toEqual([
			{ type: "text", text: "before" },
			{ type: "reasoning", text: "- [1] https://example.test" },
			{ type: "text", text: "after" },
		]);
	});

	it("returns plain text when no reasoning tags exist", () => {
		expect(parseContentToParts("plain answer")).toEqual([
			{ type: "text", text: "plain answer" },
		]);
	});

	it("converts shortcut action names", () => {
		expect(convertActionName("clear-messages")).toBe("clearMessages");
		expect(convertActionName("switch-to-tab-1")).toBe("switchToTab1");
	});
});

describe("importLegacyData", () => {
	it("imports providers, models, threads, messages, settings and shortcuts", async () => {
		const { storage, values } = makeStorage();

		const result = await importLegacyData({ data: baseData() }, storage);

		expect(result.success).toBe(true);
		expect((values.get("app-providers") as unknown[]).length).toBe(1);
		expect((values.get("app-models") as unknown[]).length).toBe(1);
		expect(values.get("app-thread:t1")).toMatchObject({ title: "Thread 1" });

		const messages = values.get("app-chat-messages:t1") as Array<{
			parts: Array<{ type: string }>;
		}>;
		expect(messages[0].parts.map((part) => part.type)).toEqual(["text", "reasoning", "text"]);
		expect(values.get("ThreadStorage:thread-metadata")).toEqual({
			threadIds: ["t1"],
			favorites: ["t1"],
		});
		expect(values.get("GeneralSettingsStorage:state")).toMatchObject({
			language: "en",
			autoUpdate: true,
		});
		const shortcuts = values.get("ShortcutSettingsStorage:state") as {
			shortcuts: Array<{ action: string }>;
		};
		expect(shortcuts.shortcuts.some((shortcut) => shortcut.action === "newChat")).toBe(true);
	});

	it("updates matching providers even when no new provider is added", async () => {
		const existing = {
			id: "openai",
			name: "OpenAI",
			apiKey: "old-key",
		};
		const { storage, values } = makeStorage({ "app-providers": [existing] });
		const input = {
			data: {
				...baseData(),
				providers: [{ ...baseData().providers[0], id: "legacy-openai", name: "OpenAI" }],
				models: [],
				threads: [],
				messages: [],
			},
		};

		const result = await importLegacyData(input, storage);

		expect(result.success).toBe(true);
		const providers = values.get("app-providers") as Array<{ apiKey: string }>;
		expect(providers).toHaveLength(1);
		expect(providers[0].apiKey).toBe("sk-test");
	});

	it("skips duplicate threads instead of writing twice", async () => {
		const data = baseData();
		data.threads.push({ ...data.threads[0] });
		const { storage, values } = makeStorage();

		const result = await importLegacyData({ data }, storage);

		expect(result.success).toBe(true);
		expect(
			(values.get("ThreadStorage:thread-metadata") as { threadIds: string[] }).threadIds,
		).toEqual(["t1"]);
	});

	it("does not mutate the input message metadata", async () => {
		const data = baseData();
		const metadata = data.messages[0].metadata;
		const { storage } = makeStorage();

		await importLegacyData({ data }, storage);

		expect(metadata).toEqual({});
	});

	it("reports failure so the caller can roll back when a section fails", async () => {
		const storage: LegacyImportStorage = {
			getItemInternal: async (key) => (key === "app-models" ? null : null),
			setItemInternal: async (key) => {
				if (key === "app-models") throw new Error("disk full");
			},
		};

		const result = await importLegacyData({ data: baseData() }, storage);

		expect(result.success).toBe(false);
		expect(result.message).toContain("errors");
	});

	it("rejects invalid input without writing", async () => {
		const { storage, values } = makeStorage();

		const result = await importLegacyData({ data: { providers: [] } }, storage);

		expect(result.success).toBe(false);
		expect(values.size).toBe(0);
	});

	it("tolerates partially corrupt collections", async () => {
		const { storage, values } = makeStorage();
		const input = {
			data: {
				providers: [null, undefined, 42, { id: "p1", name: "P" }],
				models: [{ id: "m1", name: "m" }],
				threads: [null, { id: "t1", title: "T", updatedAt: "not-a-date" }],
				threadMcpServers: null,
				messages: [null, { id: "msg", threadId: "t1", content: 123 }],
				attachments: [],
				mcpServers: {},
				settings: "invalid",
				shortcuts: [null],
			},
		};

		const result = await importLegacyData(input, storage);

		expect(result.success).toBe(true);
		expect(values.has("app-thread:t1")).toBe(true);
	});
});
