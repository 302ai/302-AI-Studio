import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";

/** Absolute path that is not the filesystem root ("/", "C:\\"). */
export function isNonRootAbsolutePath(value: unknown): value is string {
	if (typeof value !== "string" || value.trim() === "") return false;
	if (!path.isAbsolute(value)) return false;
	const resolved = path.resolve(value);
	const root = path.parse(resolved).root;
	return resolved !== root && resolved !== ".";
}

/**
 * True when `candidate` is inside `parent`. Uses path.relative instead of
 * string prefix matching, so `/data/cache-evil` is NOT considered a child of
 * `/data/cache`.
 */
export function isPathInside(
	parent: string,
	candidate: string,
	options: { allowEqual?: boolean } = {},
): boolean {
	if (!isNonRootAbsolutePath(parent)) return false;
	if (typeof candidate !== "string" || candidate.trim() === "") return false;
	if (!path.isAbsolute(candidate)) return false;

	const relative = path.relative(path.resolve(parent), path.resolve(candidate));
	if (relative === "") return options.allowEqual === true;
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function assertPathInside(parent: string, candidate: string, label = "path"): void {
	if (!isPathInside(parent, candidate)) {
		throw new Error(`${label} escapes allowed root`);
	}
}

/**
 * Sanitize a single filename component (not a relative path). Removes path
 * separators, traversal names, control characters and Windows-reserved chars.
 */
export function sanitizeFileComponent(value: unknown, fallback = "file"): string {
	if (typeof value !== "string") return fallback;
	const sanitized = value
		.trim()
		.replace(/[\p{Cc}<>:"/\\|?*]/gu, "_")
		.replace(/^\.+$/, "")
		.replace(/^\.+/, "");
	return sanitized.length > 0 ? sanitized : fallback;
}

/**
 * Normalize a user-supplied relative path (e.g. workspace sub-directory).
 * Returns null when it is absolute, empty, or contains a `..` segment.
 * The returned value always uses the platform separator and never starts with
 * a separator.
 */
export function sanitizeRelativeSubPath(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const normalized = value.replace(/\\/g, "/").trim();
	if (normalized === "" || normalized.startsWith("/")) return null;

	const segments = normalized.split("/").filter((segment) => segment !== "");
	if (segments.length === 0) return null;
	if (segments.some((segment) => segment === ".." || segment === ".")) return null;
	if (segments.some((segment) => /\p{Cc}/u.test(segment))) return null;

	return segments.join(path.sep);
}

/** Reject archive entries that could escape the extraction root. */
export function isArchiveEntrySafe(entryName: unknown): boolean {
	if (typeof entryName !== "string" || entryName.trim() === "") return false;
	const normalized = entryName.replace(/\\/g, "/");
	if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return false;
	const segments = normalized.split("/");
	return !segments.some((segment) => segment === "..");
}

export async function isSymbolicLink(targetPath: string): Promise<boolean> {
	try {
		return (await lstat(targetPath)).isSymbolicLink();
	} catch {
		return false;
	}
}

/** Join a sanitized single component to `parent`, or null if it escapes. */
export function resolveSafeChildPath(
	parent: string,
	name: unknown,
	fallback = "file",
): string | null {
	const child = path.join(parent, sanitizeFileComponent(name, fallback));
	return isPathInside(parent, child) ? child : null;
}

/**
 * Resolve the directory that `deleteTempDir` is allowed to remove.
 * Returns null for empty/relative paths, prefix collisions, symlinked temp
 * roots, or when the parent would be the temp root itself.
 */
export function resolveTempCleanupBase(tempDir: string, dirPath: string): string | null {
	if (!isNonRootAbsolutePath(tempDir)) return null;
	if (!isNonRootAbsolutePath(dirPath)) return null;
	if (!isPathInside(tempDir, dirPath)) return null;

	const base = path.resolve(dirPath, "..");
	if (!isPathInside(tempDir, base)) return null;
	return base;
}

/**
 * Verify that every entry under `root` resolves inside `root`. Symlinks are
 * followed with realpath; symlink blocks are never traversed recursively.
 * Throws on the first escape.
 */
export async function assertTreeContained(root: string): Promise<void> {
	const realRoot = await realpath(root);

	const walk = async (current: string): Promise<void> => {
		const entries = await readdir(current, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = path.join(current, entry.name);
			if (entry.isSymbolicLink()) {
				const target = await realpath(fullPath).catch(() => null);
				if (!target || !isPathInside(realRoot, target, { allowEqual: true })) {
					throw new Error(`Symlink escapes extraction root: ${fullPath}`);
				}
				continue;
			}
			if (entry.isDirectory()) {
				await walk(fullPath);
			}
		}
	};

	await walk(root);
}
