import { cp, mkdir, open, readdir, rename, rm, stat } from "fs/promises";
import { join } from "path";

const ZIP_SIGNATURES = [
	Buffer.from([0x50, 0x4b, 0x03, 0x04]), // local file header
	Buffer.from([0x50, 0x4b, 0x05, 0x06]), // empty archive
	Buffer.from([0x50, 0x4b, 0x07, 0x08]), // spanned archive
];

/** Cheap structural validation before handing the file to extract-zip. */
export async function isValidZipSignature(zipPath: string): Promise<boolean> {
	try {
		const handle = await open(zipPath, "r");
		try {
			const header = Buffer.alloc(4);
			const { bytesRead } = await handle.read(header, 0, 4, 0);
			if (bytesRead < 4) return false;
			return ZIP_SIGNATURES.some((signature) => header.equals(signature));
		} finally {
			await handle.close();
		}
	} catch {
		return false;
	}
}

/** Recursively list files in a directory. Missing directory => empty list. */
export async function getAllFiles(dirPath: string): Promise<string[]> {
	const files: string[] = [];

	async function walk(dir: string): Promise<void> {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return;
			throw error;
		}

		for (const entry of entries) {
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				await walk(fullPath);
			} else if (entry.isFile()) {
				files.push(fullPath);
			}
		}
	}

	await walk(dirPath);
	return files;
}

/** Merge `source` into `dest`, overwriting files and preserving directories. */
export async function mergeDirectories(source: string, dest: string): Promise<void> {
	const entries = await readdir(source, { withFileTypes: true });

	for (const entry of entries) {
		const sourcePath = join(source, entry.name);
		const destPath = join(dest, entry.name);

		if (entry.isDirectory()) {
			await mkdir(destPath, { recursive: true });
			await mergeDirectories(sourcePath, destPath);
		} else if (entry.isFile()) {
			await cp(sourcePath, destPath);
		}
	}
}

/**
 * Replace `storagePath` with a copy of `backupPath` without a window where the
 * storage directory is empty and unable to be recovered.
 *
 * The backup is first copied to a staging directory next to the storage path.
 * Only after that copy succeeds is the old directory removed and the staging
 * directory renamed into place. If anything fails before the rename, the
 * original storage directory is untouched (or can be restored from staging).
 */
export async function safeRestoreDirectory(backupPath: string, storagePath: string): Promise<void> {
	const backupStat = await stat(backupPath).catch(() => null);
	if (!backupStat?.isDirectory()) {
		throw new Error(`Backup directory does not exist: ${backupPath}`);
	}
	if (backupPath === storagePath) {
		throw new Error("Backup path and storage path must differ");
	}

	const stagingPath = `${storagePath}_restore_${Date.now()}`;
	await cp(backupPath, stagingPath, { recursive: true });

	try {
		await rm(storagePath, { recursive: true, force: true });
		try {
			await rename(stagingPath, storagePath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EXDEV" && code !== "EPERM") throw error;
			// Cross-device or locked rename: fall back to a copy. Staging is
			// still intact so the data is never lost.
			await cp(stagingPath, storagePath, { recursive: true });
			await rm(stagingPath, { recursive: true, force: true });
		}
	} catch (error) {
		// Keep the staging copy for manual recovery when replacing the live
		// storage directory failed halfway.
		throw new Error(
			`Failed to restore storage from ${backupPath}: ${
				error instanceof Error ? error.message : String(error)
			}. Recoverable copy: ${stagingPath}`,
		);
	}
}
