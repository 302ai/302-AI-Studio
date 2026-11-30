import path from "node:path";
import { describe, expect, it } from "vitest";

import { resolveWorkspaceChild } from "./workspace-paths";

describe("resolveWorkspaceChild", () => {
	const workspace = path.resolve("/tmp/runtime/workspace");

	it("resolves nested relative paths", () => {
		expect(resolveWorkspaceChild(workspace, "project")).toBe(path.join(workspace, "project"));
		expect(resolveWorkspaceChild(workspace, "projects/app")).toBe(
			path.join(workspace, "projects", "app"),
		);
	});

	it("rejects traversal and absolute paths", () => {
		expect(resolveWorkspaceChild(workspace, "..")).toBeNull();
		expect(resolveWorkspaceChild(workspace, "../other")).toBeNull();
		expect(resolveWorkspaceChild(workspace, "projects/../../other")).toBeNull();
		expect(resolveWorkspaceChild(workspace, "/etc")).toBeNull();
		expect(resolveWorkspaceChild(workspace, "")).toBeNull();
		expect(resolveWorkspaceChild(workspace, "./")).toBeNull();
	});

	it("rejects prefix-collision siblings", () => {
		// Constructing `../workspace-evil` must not pass even though the
		// resolved string starts with the workspace prefix.
		expect(resolveWorkspaceChild(workspace, "../workspace-evil")).toBeNull();
	});

	it("rejects malformed values", () => {
		expect(resolveWorkspaceChild(workspace, undefined)).toBeNull();
		expect(resolveWorkspaceChild(workspace, 42)).toBeNull();
	});
});
