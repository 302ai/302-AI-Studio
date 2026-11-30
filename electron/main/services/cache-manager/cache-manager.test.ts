import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { settingsGetMock, settingsSetMock } = vi.hoisted(() => ({
	settingsGetMock: vi.fn(async () => ({})),
	settingsSetMock: vi.fn(async () => {}),
}));

vi.mock("../storage-service/general-settings-storage", () => ({
	generalSettingsStorage: {
		getItemInternal: settingsGetMock,
		setItemInternal: settingsSetMock,
	},
}));

import { CacheManager } from "./index";

interface CacheInternals {
	initialized: boolean;
	currentCacheRoot: string | null;
	isValidCacheBase(baseDir: string): Promise<boolean>;
	cleanupStrayFiles(baseDir: string): Promise<void>;
}

const internals = (manager: CacheManager): CacheInternals => manager as unknown as CacheInternals;

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
	const dir = await mkdtemp(join(tmpdir(), "cache-manager-test-"));
	tempDirs.push(dir);
	return dir;
};

beforeEach(() => {
	vi.clearAllMocks();
	settingsGetMock.mockResolvedValue({});
});

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("CacheManager path boundaries", () => {
	it("rejects empty, relative, root and home cache bases", async () => {
		const manager = new CacheManager();
		const api = internals(manager);

		await expect(api.isValidCacheBase("")).resolves.toBe(false);
		await expect(api.isValidCacheBase("relative/path")).resolves.toBe(false);
		await expect(api.isValidCacheBase("/")).resolves.toBe(false);
		await expect(api.isValidCacheBase(homedir())).resolves.toBe(false);

		const valid = await makeTempDir();
		await expect(api.isValidCacheBase(valid)).resolves.toBe(true);
	});

	it("only removes the exact known stray subdirectory", async () => {
		const manager = new CacheManager();
		const base = await makeTempDir();
		await mkdir(join(base, "temp"), { recursive: true });
		await mkdir(join(base, "temp-evil"), { recursive: true });
		await writeFile(join(base, "temp", "cache.bin"), "x");
		await writeFile(join(base, "temp-evil", "keep.bin"), "keep");

		await internals(manager).cleanupStrayFiles(base);

		await expect(readdir(base)).resolves.toEqual(["temp-evil"]);
		await expect(readFile(join(base, "temp-evil", "keep.bin"), "utf-8")).resolves.toBe("keep");
	});

	it("does nothing for empty/relative bases during stray cleanup", async () => {
		const manager = new CacheManager();
		await expect(internals(manager).cleanupStrayFiles("")).resolves.toBeUndefined();
		await expect(internals(manager).cleanupStrayFiles("relative")).resolves.toBeUndefined();
	});

	it("clears only the managed temp dir and never sibling directories", async () => {
		const manager = new CacheManager();
		const root = await makeTempDir();
		const sibling = await makeTempDir();
		await mkdir(join(root, "temp"), { recursive: true });
		await writeFile(join(root, "temp", "cache.bin"), "x");
		await writeFile(join(sibling, "precious.bin"), "precious");

		const api = internals(manager);
		api.initialized = true;
		api.currentCacheRoot = root;
		await manager.clearAllCache();

		await expect(readdir(join(root, "temp"))).resolves.toEqual([]);
		await expect(readFile(join(sibling, "precious.bin"), "utf-8")).resolves.toBe("precious");
	});

	it("refuses to empty a symlinked temp directory", async () => {
		const manager = new CacheManager();
		const root = await makeTempDir();
		const external = await makeTempDir();
		await mkdir(root, { recursive: true });
		await writeFile(join(external, "precious.bin"), "precious");
		await symlink(external, join(root, "temp"));

		const api = internals(manager);
		api.initialized = true;
		api.currentCacheRoot = root;
		await manager.clearAllCache();

		await expect(readFile(join(external, "precious.bin"), "utf-8")).resolves.toBe("precious");
	});

	it("migrates to a new cache base and removes only the old managed root", async () => {
		const manager = new CacheManager();
		const oldBase = await makeTempDir();
		const newBase = await makeTempDir();
		const oldRoot = join(oldBase, "302-ai-studio");
		await mkdir(join(oldRoot, "temp"), { recursive: true });
		await writeFile(join(oldRoot, "temp", "cache.bin"), "cache");
		await writeFile(join(oldBase, "user-file.txt"), "user");

		const api = internals(manager);
		api.initialized = true;
		api.currentCacheRoot = oldRoot;

		await manager.setCacheDirectory(newBase);

		await expect(
			readFile(join(newBase, "302-ai-studio", "temp", "cache.bin"), "utf-8"),
		).resolves.toBe("cache");
		await expect(readFile(join(oldBase, "user-file.txt"), "utf-8")).resolves.toBe("user");
		await expect(readdir(oldBase)).resolves.toEqual(["user-file.txt"]);
		expect(settingsSetMock).toHaveBeenCalledWith(
			"state",
			expect.objectContaining({ cacheDirectory: newBase }),
		);
	});

	it("rejects empty cache bases without touching state", async () => {
		const manager = new CacheManager();
		await expect(manager.setCacheDirectory("")).rejects.toThrow("Invalid cache directory");
		expect(settingsSetMock).not.toHaveBeenCalled();
	});

	it("refuses to migrate a non-managed root such as filesystem root", async () => {
		const manager = new CacheManager();
		const newBase = await makeTempDir();
		const api = internals(manager);
		api.initialized = true;
		api.currentCacheRoot = "/";

		await expect(manager.setCacheDirectory(newBase)).rejects.toThrow(
			"Refusing to migrate unsafe cache roots",
		);
	});
});
