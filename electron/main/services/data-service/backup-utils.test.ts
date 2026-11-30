import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";

import {
	getAllFiles,
	isValidZipSignature,
	mergeDirectories,
	safeRestoreDirectory,
} from "./backup-utils";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
	const dir = await mkdtemp(join(tmpdir(), "backup-utils-test-"));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("backup-utils", () => {
	it("accepts zip signatures and rejects other files", async () => {
		const dir = await makeTempDir();
		const zip = join(dir, "valid.zip");
		const invalid = join(dir, "invalid.zip");
		const empty = join(dir, "empty.zip");

		await writeFile(zip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));
		await writeFile(invalid, "not a zip");
		await writeFile(empty, Buffer.from([0x50, 0x4b, 0x05, 0x06]));

		await expect(isValidZipSignature(zip)).resolves.toBe(true);
		await expect(isValidZipSignature(invalid)).resolves.toBe(false);
		await expect(isValidZipSignature(empty)).resolves.toBe(true);
		await expect(isValidZipSignature(join(dir, "missing.zip"))).resolves.toBe(false);
	});

	it("lists files recursively and tolerates a missing directory", async () => {
		const dir = await makeTempDir();
		await mkdir(join(dir, "nested"), { recursive: true });
		await writeFile(join(dir, "a.json"), "{}");
		await writeFile(join(dir, "nested", "b.json"), "{}");

		const files = await getAllFiles(dir);
		expect(files.map((file) => file.replace(dir, "")).sort()).toEqual([
			"/a.json",
			"/nested/b.json",
		]);
		await expect(getAllFiles(join(dir, "missing"))).resolves.toEqual([]);
	});

	it("merges directories and overwrites duplicate files", async () => {
		const source = await makeTempDir();
		const dest = await makeTempDir();
		await mkdir(join(source, "nested"), { recursive: true });
		await writeFile(join(source, "same.json"), "new");
		await writeFile(join(source, "nested", "child.json"), "child");
		await writeFile(join(dest, "same.json"), "old");

		await mergeDirectories(source, dest);

		await expect(readFile(join(dest, "same.json"), "utf-8")).resolves.toBe("new");
		await expect(readFile(join(dest, "nested", "child.json"), "utf-8")).resolves.toBe("child");
	});

	it("restores storage from a backup with staging", async () => {
		const root = await makeTempDir();
		const storagePath = join(root, "storage");
		const backupPath = join(root, "backup");
		await mkdir(storagePath, { recursive: true });
		await mkdir(backupPath, { recursive: true });
		await writeFile(join(storagePath, "state.json"), "current");
		await writeFile(join(backupPath, "state.json"), "restored");

		await safeRestoreDirectory(backupPath, storagePath);

		await expect(readFile(join(storagePath, "state.json"), "utf-8")).resolves.toBe("restored");
		const entries = await readdir(root);
		expect(entries.some((entry) => entry.includes("_restore_"))).toBe(false);
	});

	it("rejects invalid backups without touching the live storage", async () => {
		const root = await makeTempDir();
		const storagePath = join(root, "storage");
		await mkdir(storagePath, { recursive: true });
		await writeFile(join(storagePath, "state.json"), "current");

		await expect(
			safeRestoreDirectory(join(root, "missing-backup"), storagePath),
		).rejects.toThrow("Backup directory does not exist");
		await expect(readFile(join(storagePath, "state.json"), "utf-8")).resolves.toBe("current");
	});
});
