import archiver from "archiver";
import { createWriteStream } from "fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
	app: { getPath: () => "/tmp" },
	dialog: {
		showOpenDialog: vi.fn(),
		showSaveDialog: vi.fn(),
	},
}));

vi.mock("@electron/main/constants", () => ({ isDev: true }));

vi.mock("../app-service/user-data-manager", () => ({
	userDataManager: {
		storagePath: "/tmp",
		getBackupDirectory: () => "/tmp",
		cleanupOldBackups: vi.fn(),
		listBackups: vi.fn(() => []),
	},
}));

vi.mock("../storage-service", () => ({
	storageService: {
		getItemInternal: vi.fn(async () => null),
		setItemInternal: vi.fn(async () => {}),
	},
}));

import { DataService } from "./index";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
	const dir = await mkdtemp(join(tmpdir(), "data-service-test-"));
	tempDirs.push(dir);
	return dir;
};

const createZip = async (outputPath: string, files: Record<string, string>): Promise<void> => {
	const output = createWriteStream(outputPath);
	const archive = archiver("zip");
	await new Promise<void>((resolve, reject) => {
		output.on("close", () => resolve());
		archive.on("error", reject);
		archive.pipe(output);
		for (const [name, content] of Object.entries(files)) {
			archive.append(content, { name });
		}
		void archive.finalize();
	});
};

beforeEach(() => {
	vi.clearAllMocks();
});

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("DataService import/restore", () => {
	it("imports a zip, merges files and keeps a pre-import backup", async () => {
		const root = await makeTempDir();
		const storagePath = join(root, "storage");
		const backupDirectory = join(root, "backups");
		const zipPath = join(root, "import.zip");
		await mkdir(storagePath, { recursive: true });
		await mkdir(join(storagePath, "nested"), { recursive: true });
		await writeFile(join(storagePath, "state.json"), "old");
		await writeFile(join(storagePath, "keep.json"), "keep");
		await createZip(zipPath, {
			"state.json": "new",
			"nested/extra.json": "extra",
		});

		const service = new DataService({ storagePath, backupDirectory });
		const result = await service.importStorageFromPath(zipPath);

		expect(result.success).toBe(true);
		expect(result.importedFiles).toBe(2);
		await expect(readFile(join(storagePath, "state.json"), "utf-8")).resolves.toBe("new");
		await expect(readFile(join(storagePath, "nested/extra.json"), "utf-8")).resolves.toBe(
			"extra",
		);
		await expect(readFile(join(storagePath, "keep.json"), "utf-8")).resolves.toBe("keep");

		expect(result.backupPath).toBeDefined();
		await expect(readFile(join(result.backupPath!, "state.json"), "utf-8")).resolves.toBe(
			"old",
		);
	});

	it("rejects a non-zip file and leaves storage untouched", async () => {
		const root = await makeTempDir();
		const storagePath = join(root, "storage");
		const backupDirectory = join(root, "backups");
		const invalidZip = join(root, "not-a-zip.zip");
		await mkdir(storagePath, { recursive: true });
		await writeFile(join(storagePath, "state.json"), "old");
		await writeFile(invalidZip, "this is not a zip");

		const service = new DataService({ storagePath, backupDirectory });
		const result = await service.importStorageFromPath(invalidZip);

		expect(result.success).toBe(false);
		expect(result.message).toContain("Invalid backup");
		await expect(readFile(join(storagePath, "state.json"), "utf-8")).resolves.toBe("old");
	});

	it("rolls back storage when extraction fails mid-import", async () => {
		const root = await makeTempDir();
		const storagePath = join(root, "storage");
		const backupDirectory = join(root, "backups");
		const brokenZip = join(root, "broken.zip");
		await mkdir(storagePath, { recursive: true });
		await writeFile(join(storagePath, "state.json"), "old");
		// Valid local-file-header signature, invalid archive body.
		await writeFile(brokenZip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02]));

		const service = new DataService({ storagePath, backupDirectory });
		await expect(service.importStorageFromPath(brokenZip)).rejects.toThrow();
		await expect(readFile(join(storagePath, "state.json"), "utf-8")).resolves.toBe("old");
	});

	it("restores from a backup and snapshots the current state first", async () => {
		const root = await makeTempDir();
		const storagePath = join(root, "storage");
		const backupDirectory = join(root, "backups");
		const sourceBackup = join(root, "source-backup");
		await mkdir(storagePath, { recursive: true });
		await mkdir(sourceBackup, { recursive: true });
		await writeFile(join(storagePath, "state.json"), "current");
		await writeFile(join(sourceBackup, "state.json"), "backup");

		const service = new DataService({ storagePath, backupDirectory });
		const result = await service.restoreFromBackupPath(sourceBackup);

		expect(result.success).toBe(true);
		await expect(readFile(join(storagePath, "state.json"), "utf-8")).resolves.toBe("backup");
		expect(result.backupPath).toBeDefined();
		await expect(readFile(join(result.backupPath!, "state.json"), "utf-8")).resolves.toBe(
			"current",
		);
	});

	it("reports a missing backup without changing storage", async () => {
		const root = await makeTempDir();
		const storagePath = join(root, "storage");
		const backupDirectory = join(root, "backups");
		await mkdir(storagePath, { recursive: true });
		await writeFile(join(storagePath, "state.json"), "current");

		const service = new DataService({ storagePath, backupDirectory });
		const result = await service.restoreFromBackupPath(join(root, "missing"));

		expect(result.success).toBe(false);
		expect(result.message).toBe("Backup not found");
		await expect(readFile(join(storagePath, "state.json"), "utf-8")).resolves.toBe("current");
	});
});
