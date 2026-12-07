/**
 * Agent tool extension for the OpenAI ChatGPT (Codex) OAuth plugin.
 *
 * The implementation graph is intentionally loaded lazily: OpenCode imports
 * every configured plugin before it knows which host contract (V1 server hook
 * or V2 setup hook) it will invoke, and the full runtime graph carries a large
 * module-evaluation cost. Keeping this entrypoint small also lets the Node
 * compile cache be enabled before any implementation module is compiled.
 */

import * as nodeModule from "node:module";
import type { Hooks, PluginInput } from "@opencode-ai/plugin";

// Best-effort by design: Node treats compile-cache activation as an
// optimization rather than a hard dependency and reports failures instead of
// throwing. Call it before the implementation graph is dynamically imported.
// Node 20 is still exercised by CI even though compile caching only
// exists in newer runtimes; treat the API as optional.
(nodeModule as { enableCompileCache?: () => void }).enableCompileCache?.();

/**
 * V1 server hook. The implementation is shared with V2 and loaded only when a
 * host actually instantiates the plugin.
 */
export async function OpenAIOAuthPlugin(input: PluginInput): Promise<Hooks & { dispose: () => Promise<void> }> {
	const [{ acquireV1Runtime }, { createToolRegistry }] = await Promise.all([
		import("@ads/oc-codex-multi-auth-core"), import("./tools/index.js"),
	]);
	const { runtime, run, release } = await acquireV1Runtime(input);
	try {
		const tools = run(() => createToolRegistry(runtime.toolContext));
		for (const [name, definition] of Object.entries(tools)) {
			tools[name] = { ...definition, execute: (...args) => run(() => definition.execute(...args)) };
		}
		return {
			tool: tools,
			event: async ({ event }) => { if (event.type === "server.instance.disposed") await release(); },
			dispose: release,
		};
	} catch (error) {
		await release();
		throw error;
	}
}

// Backward-compat alias for the pre-rename export. Both names resolve to the
// same tool extension. PluginModule advertises a single default.server hook.
export const OpenAIAuthPlugin = OpenAIOAuthPlugin;

export default {
	id: "oc-codex-multi-auth-server",
	server: OpenAIOAuthPlugin,
	/** V2 Server adds Agent tools to the independently installable Core. */
	async setup(context: import("@opencode/plugin").Plugin.Context) {
		const [{ acquireCore }, { createToolRegistry }, { registerV2Tools }] = await Promise.all([
			import("@ads/oc-codex-multi-auth-core"), import("./tools/index.js"), import("./opencode-v2-tools.js"),
		]);
		const core = await acquireCore(context);
		try {
			if (!core.toolContext) throw new Error("Codex Core tool context is unavailable");
			const registration = await registerV2Tools(context, core.run, createToolRegistry(core.toolContext));
			return async () => {
				try { await registration.dispose(); }
				finally { await core.release(); }
			};
		} catch (error) {
			await core.release();
			throw error;
		}
	},
};
