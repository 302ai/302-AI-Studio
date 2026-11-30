import { mkdtemp, mkdir, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";

import {
	assertTreeContained,
	isArchiveEntrySafe,
	isNonRootAbsolutePath,
	isPathInside,
	isSymbolicLink,
	resolveSafeChildPath,
	resolveTempCleanupBase,
	sanitizeFileComponent,
	sanitizeRelativeSubPath,
} from "./path-safety";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
	const dir = await mkdtemp(join(tmpdir(), "path-safety-test-"));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("path-safety", () => {
	it("rejects empty, relative and filesystem-root paths", () => {
		expect(isNonRootAbsolutePath("")).toBe(false);
		expect(isNonRootAbsolutePath("relative/path")).toBe(false);
		expect(isNonRootAbsolutePath(".")).toBe(false);
		expect(isNonRootAbsolutePath("/")).toBe(false);

		const dir = join(tmpdir(), "example");
		expect(isNonRootAbsolutePath(dir)).toBe(true);
	});

	it("uses relative semantics instead of string prefixes", () => {
		const base = join(tmpdir(), "cache");
		expect(isPathInside(base, join(base, "temp"))).toBe(true);
		expect(isPathInside(base, base)).toBe(false);
		expect(isPathInside(base, base, { allowEqual: true })).toBe(true);
		// Sibling with a shared prefix must not pass.
		expect(isPathInside(base, join(tmpdir(), "cache-evil"))).toBe(false);
		expect(isPathInside(base, join(base, "..", "other"))).toBe(false);
		expect(isPathInside(base, "relative")).toBe(false);
		expect(isPathInside("/", join(base, "temp"))).toBe(false);
	});

	it("sanitizes filename components and relative sub-paths", () => {
		expect(sanitizeFileComponent("")).toBe("file");
		expect(sanitizeFileComponent("..")).toBe("file");
		expect(sanitizeFileComponent("../../etc/passwd")).not.toContain("/");
		expect(sanitizeFileComponent("../../etc/passwd")).not.toMatch(/^\./);
		expect(sanitizeFileComponent("a\\b:c*d", "fallback")).toBe("a_b_c_d");

		expect(sanitizeRelativeSubPath("../etc")).toBeNull();
		expect(sanitizeRelativeSubPath("a/../../b")).toBeNull();
		expect(sanitizeRelativeSubPath("/abs")).toBeNull();
		expect(sanitizeRelativeSubPath("")).toBeNull();
		expect(sanitizeRelativeSubPath("./")).toBeNull();
		expect(sanitizeRelativeSubPath("projects/my-folder")).toBe(join("projects", "my-folder"));
	});

	it("validates archive entry names", () => {
		expect(isArchiveEntrySafe("folder/file.txt")).toBe(true);
		expect(isArchiveEntrySafe("../escape.txt")).toBe(false);
		expect(isArchiveEntrySafe("folder/../../escape")).toBe(false);
		expect(isArchiveEntrySafe("/absolute")).toBe(false);
		expect(isArchiveEntrySafe("C:\\Windows\\evil")).toBe(false);
		expect(isArchiveEntrySafe("")).toBe(false);
	});

	it("resolves safe children and temp cleanup bases", () => {
		const parent = join(tmpdir(), "parent");
		const child = resolveSafeChildPath(parent, "skill");
		expect(child).toBe(join(parent, "skill"));
		expect(resolveSafeChildPath(parent, "..")).toBe(join(parent, "file"));

		expect(resolveTempCleanupBase("/tmp", "/tmp/skill-1/new")).toBe("/tmp/skill-1");
		expect(resolveTempCleanupBase("/tmp", "/tmp")).toBeNull();
		expect(resolveTempCleanupBase("/tmp", "/tmp-evil/x")).toBeNull();
		expect(resolveTempCleanupBase("/tmp", "")).toBeNull();
		expect(resolveTempCleanupBase("/tmp", "relative/x")).toBeNull();
	});

	it("rejects directory trees containing escaping symlinks", async () => {
		const root = await makeTempDir();
		const external = await makeTempDir();
		await mkdir(join(root, "nested"), { recursive: true });
		await writeFile(join(root, "nested", "file.txt"), "ok");
		await writeFile(join(external, "secret.txt"), "secret");

		await expect(assertTreeContained(root)).resolves.toBeUndefined();

		await symlink(external, join(root, "escape"));
		expect(await isSymbolicLink(join(root, "escape"))).toBe(true);
		await expect(assertTreeContained(root)).rejects.toThrow("escapes extraction root");
	});

	it("allows symlinks that stay inside the tree", async () => {
		const root = await makeTempDir();
		await mkdir(join(root, "real"), { recursive: true });
		await writeFile(join(root, "real", "file.txt"), "ok");
		await symlink(join(root, "real"), join(root, "alias"));

		await expect(assertTreeContained(root)).resolves.toBeUndefined();
	});
});
