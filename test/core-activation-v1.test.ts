import type { PluginInput } from "@opencode-ai/plugin";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import core from "../packages/core/index.js";
import server from "../packages/server/index.js";
import { acquireV1Runtime } from "../packages/core/activation-v1.js";
import * as ownerStorage from "../packages/core/lib/storage/state.js";

const { createRuntime, makeRuntime, createToolRegistry } = vi.hoisted(() => {
	const makeRuntime = (readPath = (): string | null => null) => ({
		auth: {
			provider: "openai",
			loader: async () => ({ path: readPath(), fetch: async () => readPath() }),
			methods: [{ type: "oauth", authorize: async () => ({ method: "code", path: readPath(), callback: async (code: string) => [code, readPath()] }) }],
		}, "chat.headers": vi.fn(), event: vi.fn(),
		toolContext: { readOwnerPath: () => null as string | null },
		initializeHostAuth: vi.fn(async () => readPath()), dispose: vi.fn().mockResolvedValue(undefined),
	});
	return {
		makeRuntime,
		createRuntime: vi.fn((_options: { directory: string }) => makeRuntime()),
		createToolRegistry: vi.fn((_ctx: ReturnType<typeof makeRuntime>["toolContext"]) => ({ "codex-status": { execute: async () => "ok" } })),
	};
});
vi.mock("../packages/core/index-runtime.js", () => ({ createPluginRuntime: async (options: { directory: string }) => createRuntime(options) }));
vi.mock("../packages/server/tools/index.js", () => ({ createToolRegistry }));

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
		expect(auth.auth).toMatchObject({ provider: "openai" });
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

	it("keeps V1 tool registry initialization and async execution in the owning Core copy's location", async () => {
		const input = host("/fake-v1-owner");
		const expectedPath = resolve(input.directory, "accounts.json");
		const previousPath = ownerStorage.getCurrentStoragePath();
		createRuntime.mockClear().mockImplementationOnce(({ directory }) => {
			ownerStorage.setStoragePathDirect(resolve(directory, "accounts.json"));
			const runtime = makeRuntime(ownerStorage.getCurrentStoragePath);
			runtime.toolContext.readOwnerPath = ownerStorage.getCurrentStoragePath;
			return runtime;
		});
		const owner = await core.server(input);
		try {
			expect(ownerStorage.getCurrentStoragePath()).toBe(previousPath);
			const runtime = createRuntime.mock.results[0]!.value;
			expect(await runtime.initializeHostAuth.mock.results[0]!.value).toBe(expectedPath);
			const auth = owner.auth as unknown as typeof runtime.auth;
			const options = await auth.loader();
			expect(options.path).toBe(expectedPath);
			expect(await options.fetch()).toBe(expectedPath);
			const flow = await auth.methods[0]!.authorize();
			expect(flow.path).toBe(expectedPath);
			expect(await flow.callback("code")).toEqual(["code", expectedPath]);
			vi.resetModules();
			const serverStorage = await import("../packages/core/lib/storage/state.js");
			const serverCopy = (await import("../packages/server/index.js")).default;
			expect(serverStorage.getCurrentStoragePath).not.toBe(ownerStorage.getCurrentStoragePath);
			createToolRegistry.mockImplementationOnce((ctx) => {
				const registryPath = serverStorage.getCurrentStoragePath();
				return {
					"codex-status": {
						async execute() {
							const entryPath = serverStorage.getCurrentStoragePath();
							await Promise.resolve();
							return JSON.stringify({ registryPath, entryPath, resumedPath: serverStorage.getCurrentStoragePath(), ownerPath: ctx.readOwnerPath() });
						},
					},
				};
			});
			const tools = await serverCopy.server(input);
			try {
				expect(createRuntime).toHaveBeenCalledOnce();
				const status = tools.tool?.["codex-status"] as { execute(): Promise<string> } | undefined;
				expect(status).toBeDefined();
				expect(JSON.parse(await status!.execute())).toEqual({
					registryPath: expectedPath, entryPath: expectedPath, resumedPath: expectedPath, ownerPath: expectedPath,
				});
			} finally {
				await tools.dispose();
			}
		} finally {
			await owner.dispose();
		}
	});
});
