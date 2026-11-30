import { isDev } from "@electron/main/constants";
import { createLogger } from "@shared/logger";

const logger = createLogger("services");
import type { BackupInfo, ImportResult } from "@shared/types";
import archiver from "archiver";
import { type IpcMainInvokeEvent, app, dialog } from "electron";
import extract from "extract-zip";
import { createWriteStream, existsSync } from "fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { userDataManager } from "../app-service/user-data-manager";
import {
	getAllFiles as listFilesRecursively,
	isValidZipSignature,
	mergeDirectories as mergeDirectoriesInto,
	safeRestoreDirectory,
} from "./backup-utils";
import { importLegacyJson } from "./legacy-import";

export interface DataServiceOptions {
	/** Override for tests. Defaults to the app storage directory. */
	storagePath?: string;
	/** Override for tests. Defaults to userDataManager's backup directory. */
	backupDirectory?: string;
}

export class DataService {
	private storagePath: string;
	private readonly backupDirectoryOverride?: string;
	/**
	 * Import/restore operations mutate the same storage directory and backup
	 * area. Serialize them so two concurrent operations cannot snapshot each
	 * other's half-applied state.
	 */
	private operationChain: Promise<void> = Promise.resolve();

	constructor(options: DataServiceOptions = {}) {
		this.storagePath =
			options.storagePath ??
			(isDev ? join(process.cwd(), "storage") : join(userDataManager.storagePath, "storage"));
		this.backupDirectoryOverride = options.backupDirectory;
	}

	private getBackupDirectory(): string {
		return this.backupDirectoryOverride ?? userDataManager.getBackupDirectory();
	}

	private runExclusive<T>(task: () => Promise<T>): Promise<T> {
		const run = this.operationChain.then(task);
		this.operationChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	async importLegacyJson(_event: IpcMainInvokeEvent): Promise<ImportResult> {
		return await this.runExclusive(() => this.performImportLegacyJson());
	}

	private async performImportLegacyJson(): Promise<ImportResult> {
		try {
			const storagePath = this.storagePath;

			// Create backup before importing legacy data
			const backupPath = await this.createBackupToDirectory(storagePath);
			logger.debug(`Backup created before legacy import: ${backupPath}`);

			try {
				const result = await importLegacyJson();

				if (result.success) {
					// Clean up old backups on success
					userDataManager.cleanupOldBackups(5);

					return {
						...result,
						message: `${result.message}. A backup was created before import.`,
						backupPath,
					};
				}

				// A non-success result may still have partially written data
				// (e.g. a cancelled dialog is harmless, but a validation error
				// after writes is not). Roll back to the pre-import snapshot.
				await this.rollbackImport(backupPath, storagePath, true);
				return result;
			} catch (error) {
				// Restore backup on error
				await this.rollbackImport(backupPath, storagePath, false);
				throw error;
			}
		} catch (error) {
			logger.error("Failed to import legacy JSON:", error);
			return {
				success: false,
				message: error instanceof Error ? error.message : "Unknown error occurred",
			};
		}
	}

	/**
	 * Export storage folder as a zip file
	 * @returns The path to the exported zip file, or null if cancelled
	 */
	async exportStorage(_event: IpcMainInvokeEvent): Promise<string | null> {
		try {
			// Get storage path
			const storagePath = this.storagePath;

			// Show save dialog
			const { canceled, filePath } = await dialog.showSaveDialog({
				title: "Export Storage Data",
				defaultPath: `302ai-studio-backup-${new Date().toISOString().split("T")[0]}.zip`,
				filters: [{ name: "Zip Archive", extensions: ["zip"] }],
			});

			if (canceled || !filePath) {
				return null;
			}

			// Create zip file
			await this.createZipFromFolder(storagePath, filePath);

			return filePath;
		} catch (error) {
			logger.error("Failed to export storage:", error);
			throw error;
		}
	}

	/**
	 * Import storage data from a zip file
	 * @returns ImportResult with success status and details
	 */
	async importStorage(_event: IpcMainInvokeEvent): Promise<ImportResult> {
		try {
			// Show open dialog
			const { canceled, filePaths } = await dialog.showOpenDialog({
				title: "Import Storage Data",
				filters: [{ name: "Zip Archive", extensions: ["zip"] }],
				properties: ["openFile"],
			});

			if (canceled || filePaths.length === 0) {
				return {
					success: false,
					message: "Import cancelled by user",
				};
			}

			return await this.importStorageFromPath(filePaths[0]);
		} catch (error) {
			logger.error("Failed to import storage:", error);
			return {
				success: false,
				message: error instanceof Error ? error.message : "Unknown error occurred",
			};
		}
	}

	/**
	 * Import a storage zip from a known path. Public for automation tests; not
	 * an IPC method because it has no `_event` parameter.
	 */
	async importStorageFromPath(zipPath: string): Promise<ImportResult> {
		return await this.runExclusive(() => this.performImportStorageFromPath(zipPath));
	}

	private async performImportStorageFromPath(zipPath: string): Promise<ImportResult> {
		const storagePath = this.storagePath;

		// Create backup of current storage to the backups directory
		const backupPath = await this.createBackupToDirectory(storagePath);

		try {
			// Validate zip file
			const isValid = await this.validateZipFile(zipPath);
			if (!isValid) {
				await this.rollbackImport(backupPath, storagePath, true);
				return {
					success: false,
					message: "Invalid backup file format",
				};
			}

			// Extract and merge data
			const importedFiles = await this.extractAndMergeData(zipPath, storagePath);

			// Clean up old backups (keep last 5)
			userDataManager.cleanupOldBackups(5);

			return {
				success: true,
				message: `Successfully imported ${importedFiles} files. A backup was created before import.`,
				importedFiles,
				backupPath,
			};
		} catch (error) {
			// Restore backup on error
			await this.rollbackImport(backupPath, storagePath, false);
			throw error;
		}
	}

	/**
	 * Get list of all backups
	 */
	async listBackups(_event: IpcMainInvokeEvent): Promise<BackupInfo[]> {
		return userDataManager.listBackups();
	}

	/**
	 * Restore from a specific backup
	 */
	async restoreFromBackup(_event: IpcMainInvokeEvent, backupPath: string): Promise<ImportResult> {
		try {
			return await this.restoreFromBackupPath(backupPath);
		} catch (error) {
			logger.error("Failed to restore from backup:", error);
			return {
				success: false,
				message: error instanceof Error ? error.message : "Unknown error occurred",
			};
		}
	}

	/** Restore from a known backup path (public for automation tests). */
	async restoreFromBackupPath(backupPath: string): Promise<ImportResult> {
		return await this.runExclusive(() => this.performRestoreFromBackupPath(backupPath));
	}

	private async performRestoreFromBackupPath(backupPath: string): Promise<ImportResult> {
		const storagePath = this.storagePath;

		// Validate backup exists
		if (!existsSync(backupPath)) {
			return {
				success: false,
				message: "Backup not found",
			};
		}

		// Create a backup of current state before restoring
		const preRestoreBackup = await this.createBackupToDirectory(storagePath);

		try {
			// Restore from backup
			await this.restoreBackup(backupPath, storagePath);

			// Clean up old backups
			userDataManager.cleanupOldBackups(5);

			return {
				success: true,
				message: "Successfully restored from backup",
				backupPath: preRestoreBackup,
			};
		} catch (error) {
			// If restore fails, restore the pre-restore backup
			try {
				await this.restoreBackup(preRestoreBackup, storagePath);
			} catch (rollbackError) {
				logger.error("Failed to roll back to pre-restore backup:", rollbackError);
			}
			throw error;
		}
	}

	/**
	 * Delete a specific backup
	 */
	async deleteBackup(_event: IpcMainInvokeEvent, backupPath: string): Promise<boolean> {
		try {
			if (!existsSync(backupPath)) {
				return false;
			}
			await rm(backupPath, { recursive: true, force: true });
			logger.debug(`Backup deleted: ${backupPath}`);
			return true;
		} catch (error) {
			logger.error("Failed to delete backup:", error);
			return false;
		}
	}

	/**
	 * Open backup directory in file explorer
	 */
	async openBackupDirectory(_event: IpcMainInvokeEvent): Promise<void> {
		const { shell } = await import("electron");
		const backupDir = userDataManager.getBackupDirectory();
		await shell.openPath(backupDir);
	}

	/**
	 * Create a backup of the current storage folder (legacy method for temporary backups)
	 */
	private async createBackup(storagePath: string): Promise<string> {
		const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
		const backupPath = `${storagePath}_backup_${timestamp}`;

		await cp(storagePath, backupPath, { recursive: true });
		logger.debug(`Temporary backup created at: ${backupPath}`);

		return backupPath;
	}

	/**
	 * Create a backup in the backups directory
	 */
	private async createBackupToDirectory(storagePath: string): Promise<string> {
		const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
		const backupDir = this.getBackupDirectory();
		const backupPath = join(backupDir, `backup_${timestamp}`);

		await mkdir(backupDir, { recursive: true });
		if (existsSync(storagePath)) {
			await cp(storagePath, backupPath, { recursive: true });
		} else {
			// Fresh install: an empty backup is still a valid rollback target.
			await mkdir(backupPath, { recursive: true });
		}
		logger.debug(`Backup created at: ${backupPath}`);

		return backupPath;
	}

	/**
	 * Restore storage from backup
	 */
	private async restoreBackup(backupPath: string, storagePath: string): Promise<void> {
		try {
			await safeRestoreDirectory(backupPath, storagePath);
			logger.info("Storage restored from backup");
		} catch (error) {
			logger.error("Failed to restore backup:", error);
			throw error;
		}
	}

	/**
	 * Roll back to the pre-import backup. When the restore succeeds the
	 * temporary backup is removed (unless `keepBackup` is requested).
	 * A failed restore leaves both the backup and the staging copy on disk.
	 */
	private async rollbackImport(
		backupPath: string,
		storagePath: string,
		keepBackup: boolean,
	): Promise<void> {
		try {
			await this.restoreBackup(backupPath, storagePath);
		} catch (error) {
			logger.error("Rollback failed; keeping backup for recovery:", error);
			return;
		}

		if (keepBackup) return;
		try {
			await rm(backupPath, { recursive: true, force: true });
		} catch (error) {
			logger.warn(`Failed to remove temporary import backup ${backupPath}:`, error);
		}
	}

	/**
	 * Validate that the zip file contains valid storage structure
	 */
	private async validateZipFile(zipPath: string): Promise<boolean> {
		const valid = await isValidZipSignature(zipPath);
		if (!valid) {
			logger.error(`Invalid zip file: ${zipPath}`);
		}
		return valid;
	}

	/**
	 * Extract zip and merge with existing data. Extraction happens outside the
	 * storage directory so a failed import can never leave scratch files (or
	 * recursively include itself in the next export).
	 */
	private async extractAndMergeData(zipPath: string, storagePath: string): Promise<number> {
		const tempExtractPath = await mkdtemp(join(tmpdir(), "302ai-storage-import-"));

		try {
			// Extract zip to temp location
			await this.extractZip(zipPath, tempExtractPath);

			// Count files in temp directory
			const files = await listFilesRecursively(tempExtractPath);
			const importedFiles = files.length;

			// Merge: copy all files from temp to storage (overwrites existing)
			await mergeDirectoriesInto(tempExtractPath, storagePath);

			return importedFiles;
		} finally {
			// Always remove the scratch directory, including on failure.
			await rm(tempExtractPath, { recursive: true, force: true }).catch((error) => {
				logger.warn(`Failed to clean up import directory ${tempExtractPath}:`, error);
			});
		}
	}

	/**
	 * Extract zip file to destination
	 */
	private async extractZip(zipPath: string, destPath: string): Promise<void> {
		try {
			await extract(zipPath, { dir: destPath });
		} catch (error) {
			logger.error("Failed to extract zip:", error);
			throw error;
		}
	}

	private createZipFromFolder(sourceDir: string, outputPath: string): Promise<void> {
		return new Promise((resolve, reject) => {
			const output = createWriteStream(outputPath);
			const archive = archiver("zip", {
				zlib: { level: 9 }, // Maximum compression
			});

			output.on("close", () => {
				logger.debug(`Storage exported: ${archive.pointer()} total bytes`);
				resolve();
			});

			archive.on("error", (err) => {
				reject(err);
			});

			archive.pipe(output);
			archive.directory(sourceDir, false);
			archive.finalize();
		});
	}

	async checkOldVersionData(_event: IpcMainInvokeEvent): Promise<boolean> {
		const triplitPath = join(app.getPath("userData"), "../", "302 AI Studio", "triplit");
		logger.info(triplitPath);
		return existsSync(triplitPath);
	}

	/**
	 * Select a folder and create a zip file for upload
	 * @returns Object with zip file path and folder name, or null if cancelled
	 */
	async zipFolderForUpload(
		_event: IpcMainInvokeEvent,
	): Promise<{ zipPath: string; folderName: string } | null> {
		try {
			// Show folder selection dialog
			const { canceled, filePaths } = await dialog.showOpenDialog({
				title: "Select Folder to Upload",
				properties: ["openDirectory"],
			});

			if (canceled || filePaths.length === 0) {
				return null;
			}

			const selectedFolderPath = filePaths[0];
			const folderName = selectedFolderPath.split(/[/\\]/).pop() || "folder";

			// Create temp directory for zip file
			const tempDir = app.getPath("temp");
			const timestamp = Date.now();
			const zipFileName = `${folderName}-upload-${timestamp}.zip`;
			const zipPath = join(tempDir, zipFileName);

			// Create zip file
			await this.createZipFromFolder(selectedFolderPath, zipPath);

			return { zipPath, folderName };
		} catch (error) {
			logger.error("Failed to create zip for upload:", error);
			throw error;
		}
	}

	/**
	 * Select a folder for upload (returns path only, no zip)
	 * @returns Object with folder path and folder name, or null if cancelled
	 */
	async selectFolderForUpload(
		_event: IpcMainInvokeEvent,
	): Promise<{ folderPath: string; folderName: string } | null> {
		try {
			// Show folder selection dialog
			const { canceled, filePaths } = await dialog.showOpenDialog({
				title: "Select Folder to Upload",
				properties: ["openDirectory"],
			});

			if (canceled || filePaths.length === 0) {
				return null;
			}

			const folderPath = filePaths[0];
			const folderName = folderPath.split(/[/\\]/).pop() || "folder";

			return { folderPath, folderName };
		} catch (error) {
			logger.error("Failed to select folder:", error);
			throw error;
		}
	}

	/**
	 * Export chat content to a file
	 * @param content - The content to export
	 * @param extension - File extension (md, txt, json, html)
	 * @param filterName - Filter name for save dialog
	 * @param defaultFileName - Default file name
	 * @returns The path to the exported file, or null if cancelled
	 */
	async exportChatToFile(
		_event: IpcMainInvokeEvent,
		content: string,
		extension: string,
		filterName: string,
		defaultFileName: string,
	): Promise<string | null> {
		try {
			const { canceled, filePath } = await dialog.showSaveDialog({
				title: "导出会话记录",
				defaultPath: defaultFileName,
				filters: [{ name: filterName, extensions: [extension] }],
			});

			if (canceled || !filePath) {
				return null;
			}

			await writeFile(filePath, content, "utf-8");
			return filePath;
		} catch (error) {
			logger.error("Failed to export chat:", error);
			throw error;
		}
	}
}

export const dataService = new DataService();
