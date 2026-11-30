import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getTempDirMock } = vi.hoisted(() => ({
	getTempDirMock: vi.fn(() => ""),
}));

vi.mock("../services/cache-manager", () => ({
	cacheManager: { getTempCacheDir: () => getTempDirMock() },
}));

import { TempStorage } from "./temp-storage";

const tempDirs: string[] = [];
let tempDir: string;

beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "temp-storage-test-"));
	tempDirs.push(tempDir);
	getTempDirMock.mockReturnValue(tempDir);
});

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("TempStorage", () => {
	it("writes files inside the managed temp dir and round-trips data", () => {
		const filePath = TempStorage.writeData({ hello: "world" }, "thread");

		expect(dirname(filePath)).toBe(tempDir);
		expect(TempStorage.readData<{ hello: string }>(filePath)).toEqual({ hello: "world" });
	});

	it("sanitizes prefixes that try to escape the temp dir", async () => {
		const filePath = TempStorage.writeData({ value: 1 }, "../../evil");

		expect(dirname(filePath)).toBe(tempDir);
		const entries = await readdir(tempDir);
		expect(entries).toContain(filePath.split("/").pop());
		expect(existsSync(join(tempDir, "..", "evil"))).toBe(false);
	});

	it("refuses to read or delete outside the temp dir", async () => {
		const outside = await mkdtemp(join(tmpdir(), "temp-storage-outside-"));
		tempDirs.push(outside);
		const outsideFile = join(outside, "keep.txt");
		await writeFile(outsideFile, "keep");

		expect(TempStorage.readData(outsideFile)).toBeNull();
		TempStorage.cleanupFile(outsideFile);

		expect(existsSync(outsideFile)).toBe(true);
	});

	it("cleans registered files individually and in bulk", async () => {
		const first = TempStorage.writeData({ a: 1 }, "first");
		const second = TempStorage.writeData({ b: 2 }, "second");

		TempStorage.cleanupFile(first);
		expect(existsSync(first)).toBe(false);
		expect(existsSync(second)).toBe(true);

		TempStorage.cleanupAll();
		expect(existsSync(second)).toBe(false);
	});

	it("tolerates invalid JSON and missing files", async () => {
		const filePath = join(tempDir, "broken.json");
		await writeFile(filePath, "{not-json");

		expect(TempStorage.readData(filePath)).toBeNull();
		expect(TempStorage.readData(join(tempDir, "missing.json"))).toBeNull();
	});
});
