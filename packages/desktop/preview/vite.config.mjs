import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
	root: path("./"),
	plugins: [solid()],
	server: { host: "127.0.0.1" },
	resolve: {
		alias: [
			{ find: /^@opencode\/plugin\/(gui|rpc)$/, replacement: path("./mock-host.js") },
			{ find: "@ads/oc-codex-multi-auth-core/quota-rpc", replacement: path("../../core/quota-rpc.ts") },
		],
	},
});
