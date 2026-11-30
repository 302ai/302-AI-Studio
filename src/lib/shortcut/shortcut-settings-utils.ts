import type { ShortcutAction, ShortcutScope } from "$lib/shortcut/shortcut-config";

export interface ShortcutSettingsBinding {
	id: string;
	action: ShortcutAction;
	keys: string[];
	scope: ShortcutScope;
	order: number;
	version?: number;
}

export interface ShortcutSyncPayload {
	id: string;
	action: ShortcutAction;
	keys: string[];
	scope: ShortcutScope;
	order: number;
}

/**
 * Serialized shape sent to the main process. Always copies keys so reactive
 * Svelte state is never handed to IPC by reference.
 */
export function toShortcutSyncPayload(
	shortcuts: readonly ShortcutSettingsBinding[],
): ShortcutSyncPayload[] {
	return shortcuts.map((shortcut) => ({
		id: shortcut.id,
		action: shortcut.action,
		keys: [...shortcut.keys],
		scope: shortcut.scope,
		order: shortcut.order,
	}));
}

/**
 * Migrate macOS key names to the Windows/Linux equivalents. Returns new
 * objects and never mutates persisted state in place.
 */
export function migratePlatformKeys(
	shortcuts: readonly ShortcutSettingsBinding[],
	isMac: boolean,
): { shortcuts: ShortcutSettingsBinding[]; changed: boolean } {
	if (isMac) {
		return { shortcuts: shortcuts.map((shortcut) => ({ ...shortcut })), changed: false };
	}

	let changed = false;
	const migrated = shortcuts.map((shortcut) => {
		const keys = shortcut.keys.map((key) => {
			if (key === "Cmd") {
				changed = true;
				return "Ctrl";
			}
			if (key === "Option") {
				changed = true;
				return "Alt";
			}
			return key;
		});
		return { ...shortcut, keys };
	});
	return { shortcuts: migrated, changed };
}
