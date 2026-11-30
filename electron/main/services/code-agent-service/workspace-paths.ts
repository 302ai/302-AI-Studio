import path from "node:path";

import { isPathInside, sanitizeRelativeSubPath } from "../../utils/path-safety";

/**
 * Resolve a user-supplied relative workspace path against the workspace root.
 *
 * Returns null for absolute paths, `..` traversal and any resolved target that
 * is not a strict child of the workspace. Uses path.relative semantics so
 * `workspace-evil` sibling directories cannot pass a string-prefix check.
 */
export function resolveWorkspaceChild(workspaceDir: string, subPath: unknown): string | null {
	const relative = sanitizeRelativeSubPath(subPath);
	if (!relative) return null;

	const target = path.resolve(workspaceDir, relative);
	if (!isPathInside(workspaceDir, target)) return null;
	return target;
}
