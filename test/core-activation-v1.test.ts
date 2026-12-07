import type { PluginInput } from "@opencode-ai/plugin";
import { describe, expect, it, vi } from "vitest";
import core from "../packages/core/index.js";
import server from "../packages/server/index.js";
import { acquireV1Runtime } from "../packages/core/activation-v1.js";

const { createRuntime } = vi.hoisted(() => ({ createRuntime: vi.fn(() => ({
	auth: { provider: "openai" }, "chat.headers": vi.fn(), event: vi.fn(), toolContext: {},
	initializeHostAuth: vi.fn().mockResolvedValue(undefined), dispose: vi.fn().mockResolvedValue(undefined),
})) }));
vi.mock("../packages/core/index-runtime.js", () => ({ createPluginRuntime: async () => createRuntime() }));
vi.mock("../packages/server/tools/index.js", () => ({ createToolRegistry: () => ({ "codex-status": {} }) }));

const host = (directory: string, client = {}) => ({ directory, client }) as PluginInput;
const teardown = (directory: string) => ({ event: { type: "server.instance.disposed" as const, properties: { directory } } });

describe("V1 Core and Server", () => {
	it("attaches tools before auth without initializing host credentials or taking over event routing", async () => {
		createRuntime.mockClear();
		const input = host("/project");
		const tools = await server.server(input);
		const runtime = createRuntime.mock.results[0]!.value;
		expect(tools.tool).toHaveProperty("codex-status");
		expect(tools).not.toHaveProperty("auth");
		expect(tools).not.toHaveProperty("chat.headers");
		expect(runtime.initializeHostAuth).not.toHaveBeenCalled();
		const auth = await core.server(input);
		expect(createRuntime).toHaveBeenCalledTimes(1);
		expect(runtime.initializeHostAuth).toHaveBeenCalledOnce();
		expect(auth.auth).toBe(runtime.auth);
		expect(auth).not.toHaveProperty("tool");
		const event = { event: { type: "server.connected" as const, properties: {} } };
		await tools.event?.(event);
		await auth.event?.(event);
		expect(runtime.event).toHaveBeenCalledExactlyOnceWith(event);
		await Promise.all([auth.event?.(teardown(input.directory)), auth.event?.(teardown(input.directory))]);
		expect(runtime.dispose).not.toHaveBeenCalled();
		await tools.event?.(teardown(input.directory));
		expect(runtime.dispose).toHaveBeenCalledOnce();
		const replacement = await acquireV1Runtime(input);
		expect(createRuntime).toHaveBeenCalledTimes(2);
		await replacement.release();
	});

	it("deduplicates concurrent loads but separates clients and directories", async () => {
		const input = host("/project");
		const leases = await Promise.all([input, input, host("/project"), host("/other", input.client)].map(acquireV1Runtime));
		expect(leases[0]?.runtime).toBe(leases[1]?.runtime);
		expect(new Set(leases.map((lease) => lease.runtime)).size).toBe(3);
		await Promise.all(leases.map((lease) => lease.release()));
	});
});
