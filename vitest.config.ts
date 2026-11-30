import { sveltekit } from "@sveltejs/kit/vite";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
	plugins: [sveltekit()],
	resolve: {
		alias: {
			"@shared": fileURLToPath(new URL("./src/shared", import.meta.url)),
			"@electron": fileURLToPath(new URL("./electron", import.meta.url)),
			$lib: fileURLToPath(new URL("./src/lib", import.meta.url)),
		},
	},
	test: {
		environment: "node",
		root: rootDir,
		include: ["src/**/*.test.ts", "electron/**/*.test.ts"],
		exclude: ["node_modules/**", ".svelte-kit/**", "dist/**", "out/**", "ai302/**"],
		clearMocks: true,
		restoreMocks: true,
	},
});
