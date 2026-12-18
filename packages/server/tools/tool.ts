import type { tool as pluginTool } from "@opencode-ai/plugin/tool";
import { z } from "zod";

export type { ToolDefinition } from "@opencode-ai/plugin/tool";

// Keep the SDK's argument inference without loading it to wrap a plain definition.
export const tool: typeof pluginTool = Object.assign(<T>(input: T) => input, {
	schema: z,
});
