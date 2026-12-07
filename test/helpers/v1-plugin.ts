import type { PluginInput } from "@opencode-ai/plugin";

/** Run both public V1 hooks with the same host input, as OpenCode would. */
export async function createV1Plugin(input: PluginInput) {
	const [{ default: core }, { default: server }] = await Promise.all([
		import("../../packages/core/index.js"),
		import("../../packages/server/index.js"),
	]);
	const auth = await core.server(input);
	try {
		const tools = await server.server(input);
		return {
			...auth,
			tool: tools.tool,
			async event(input: Parameters<NonNullable<typeof auth.event>>[0]) {
				try { await auth.event?.(input); }
				finally { await tools.event?.(input); }
			},
			async dispose() {
				try { await auth.dispose(); }
				finally { await tools.dispose(); }
			},
		};
	} catch (error) {
		await auth.dispose();
		throw error;
	}
}
