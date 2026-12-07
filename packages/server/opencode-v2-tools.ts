import type { createStorageScope } from "@ads/oc-codex-multi-auth-core";
import type { Hooks } from "@opencode-ai/plugin";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";

/** Bridges the Server's legacy Agent tool registry to the V2 host. */
export function registerV2Tools(context: Plugin.Context, run: ReturnType<typeof createStorageScope>, tools: NonNullable<Hooks["tool"]>) {
	return context.tool.transform((editor) => {
		for (const [name, definition] of Object.entries(tools)) {
			const schema = z.object(definition.args);
			editor.add({
				name, description: definition.description, input: z.toJSONSchema(schema),
				execute: (input, call) => run(async () => {
					const result = await definition.execute(schema.parse(input ?? {}), {
						sessionID: call.sessionID, messageID: call.messageID, agent: call.agent,
						directory: context.location.directory, worktree: context.location.project.directory,
						abort: call.signal, metadata: (update) => { void call.progress(update).catch(() => {}); },
						ask: () => { throw new Error("Legacy tool permission requests are not supported by the V2 adapter"); },
					});
					return typeof result === "string" ? { content: result } : { content: result.output, metadata: result.metadata };
				}),
			});
		}
	});
}
