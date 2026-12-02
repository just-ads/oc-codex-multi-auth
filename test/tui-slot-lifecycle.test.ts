import { afterEach, describe, expect, it, vi } from "vitest";
import type { TuiPluginApi, TuiPluginMeta, TuiSlotPlugin } from "@opencode-ai/plugin/tui";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as storage from "../packages/core/lib/storage.js";
import * as config from "../packages/core/lib/config.js";
import * as status from "../packages/core/lib/tui-status.js";
import { createStorageScope, setStoragePathDirect } from "../packages/core/lib/storage/state.js";
import { createUsageAccountFingerprint, createUsageAccountKey } from "../packages/core/lib/codex-usage.js";
import { createTuiQuotaSnapshot, getTuiQuotaOverviewCachePath, writeSessionQuotaEntry, writeTuiQuotaOverviewSnapshot } from "../packages/core/lib/tui-quota-cache.js";

const mocks = vi.hoisted(() => ({ cleanups: [] as Array<() => void> }));
vi.mock("@opentui/solid", () => ({
	createElement: () => ({}),
	spread: (element: object, props: object) => Object.defineProperties(element, Object.getOwnPropertyDescriptors(props)),
}));
vi.mock("solid-js", () => ({
	createSignal: <T>(initial: T) => {
		let value = initial;
		return [() => value, (next: T) => { value = next; }];
	},
	onCleanup: (cleanup: () => void) => mocks.cleanups.push(cleanup),
}));
import tuiModule from "../packages/server/tui.js";

type RegisteredSlotPlugin = Omit<TuiSlotPlugin, "slots"> & {
	slots: Record<string, (ctx: unknown, props: { session_id: string }) => unknown>;
};

/**
 * `api.slots.register` hands back the registry id and `TuiSlots` offers no
 * `unregister`; teardown reaches a slot plugin through its `dispose` hook.
 * These cases pin that contract: once `dispose` or plugin teardown runs, the
 * renderer stops producing nodes instead of polling a dead api.
 */
function harness(stateDir?: string) {
	const disposers: Array<() => void> = [];
	const commandDispose = vi.fn();
	let plugin: RegisteredSlotPlugin | undefined;
	const api = {
		renderer: { width: 100 },
		state: { path: { state: stateDir }, config: {}, session: { messages: () => [] } },
		kv: { ready: false },
		slots: {
			register: (value: RegisteredSlotPlugin): string => {
				plugin = value;
				return "slot-1";
			},
		},
		command: { register: () => commandDispose },
		lifecycle: {
			signal: new AbortController().signal,
			onDispose: (fn: () => void) => {
				disposers.push(fn);
				return () => {};
			},
		},
		event: { on: () => () => {} },
	};
	return {
		api: api as unknown as TuiPluginApi,
		plugin: () => plugin,
		disposers,
		commandDispose,
	};
}

afterEach(() => {
	for (const cleanup of mocks.cleanups.splice(0)) cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("TUI status slot lifecycle", () => {
	it("starts and registers the status slot when the host has no command registry", async () => {
		const h = harness();
		delete (h.api as { command?: unknown }).command;
		await tuiModule.tui(h.api, undefined, {} as TuiPluginMeta);
		expect(h.plugin()).toBeDefined();
		expect(h.disposers.every((dispose) => typeof dispose === "function")).toBe(true);
	});

	it.each([[false, 2], [true, 4]])("coalesces mounted-slot pool reads only within the same scope (different: %s)", async (differentScopes, expectedReads) => {
		const dir = await mkdtemp(join(tmpdir(), "tui-inflight-slots-"));
		const accounts = ["FIRST", "SECOND"].map((name) => ({
			accountId: `FAKE_${name}`, refreshToken: `FAKE_REFRESH_${name}`, accessToken: `FAKE_ACCESS_${name}`,
			expiresAt: Date.now() + 3_600_000, email: `${name.toLowerCase()}@example.com`, addedAt: 1, lastUsed: 1,
		}));
		vi.spyOn(storage, "loadAccounts").mockResolvedValue({ version: 3, activeIndex: 0, accounts });
		const release = Promise.withResolvers<void>();
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			await release.promise;
			const accountId = new Headers(init?.headers).get("chatgpt-account-id");
			return new Response(JSON.stringify({ rate_limit: { primary_window: { used_percent: accountId === "FAKE_SECOND" ? 50 : 20, limit_window_seconds: 18_000 } } }), { status: 200 });
		});
		try {
			const dirs = [join(dir, "first"), join(dir, differentScopes ? "second" : "first")];
			await Promise.all(dirs.map((path) => mkdir(path, { recursive: true })));
			const h = harness(dir);
			await tuiModule.tui(h.api, undefined, {} as TuiPluginMeta);
			const render = h.plugin()?.slots["session_prompt_right"];
			if (!render) throw new Error("missing prompt slot");
			const nodes = dirs.map((path, index) => createStorageScope()(() => {
				setStoragePathDirect(join(path, "accounts.json"));
				return render({}, { session_id: `FAKE_SESSION_${index}` }) as { content: string };
			}));
			await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(expectedReads));
			release.resolve();
			await vi.waitFor(() => expect(nodes.map((node) => node.content)).toEqual(["5h 65%", "5h 65%"]));
		} finally {
			release.resolve();
			for (const cleanup of mocks.cleanups.splice(0)) cleanup();
			await rm(dir, { recursive: true, force: true });
		}
	});

	describe("quotaStatus.prefix on the mounted line", () => {
		const now = new Date(2026, 8, 5, 12, 0).getTime();
		const served: status.CompactQuotaStatus = {
			type: "ready", stale: false, accountIndex: 1, accountCount: 2, accountEmail: "someone@example.com",
			limits: [{ label: "5h", leftPercent: 8, resetAtMs: now + 2 * 3_600_000 + 60_000 }, { label: "7d", leftPercent: 83 }],
		};
		const full = "[someone@example.com] · 5h 8% resets in 2h · 7d 83%";
		const shorter = "[someone@example.com] · 5h 8% resets in 2h";
		const formatPromptStatusText = status.formatPromptStatusText;
		// The renderer reports 100 columns (a 52-column budget); a 92-column prompt row measures 52.
		const mount = async (prefix: string, rowWidth?: number): Promise<string> => {
			vi.useFakeTimers();
			vi.setSystemTime(now);
			vi.spyOn(config, "getQuotaStatus").mockReturnValue({ ...config.getQuotaStatus({}), prefix });
			vi.spyOn(status, "formatPromptStatusText").mockImplementation((params) => formatPromptStatusText({ ...params, quota: served, glyphMode: "unicode" }));
			const h = harness();
			await tuiModule.tui(h.api, undefined, {} as TuiPluginMeta);
			const node = h.plugin()?.slots["session_prompt_right"]?.({}, { session_id: "FAKE_SESSION" });
			if (!node || typeof node !== "object" || !("content" in node)) throw new Error("missing status node");
			if (rowWidth) Object.assign(node, { parent: { primaryAxis: "row", width: rowWidth, getChildren: () => [node, {}] } });
			await vi.advanceTimersByTimeAsync(500);
			return String(node.content);
		};

		it.each([[undefined], [92]])("spends the prefix from the line's own budget (row width %s)", async (rowWidth) => {
			expect(await mount("", rowWidth)).toBe(full);
			for (const prefix of ["OpenAI ", "中文 ", "e\u0301 "]) {
				expect(await mount(prefix, rowWidth)).toBe(`${prefix}${shorter}`);
			}
		});

		it("hides the line when the prefix leaves no room", async () => {
			expect(await mount("x".repeat(40), 80)).toBe("");
		});
	});

	it("renders the same pool total for bound and new sessions and notices a changed account row", async () => {
		vi.useFakeTimers();
		const dir = await mkdtemp(join(tmpdir(), "tui-session-slots-"));
		const accounts = ["first", "second"].map((name) => ({ accountId: `FAKE_${name}`, email: `${name}@example.test`, refreshToken: `FAKE_REFRESH_${name}`, addedAt: 1, lastUsed: 1 }));
		vi.spyOn(storage, "loadAccounts").mockResolvedValue({ version: 3, activeIndex: 0, accounts });
		const snapshot = {
			version: 1 as const, fetchedAt: Date.now(), accounts: accounts.map((account, index) => ({
				fingerprint: createUsageAccountFingerprint(account), index: index + 1,
				limits: [{ label: "5h", windowMinutes: 300, leftPercent: 80 - index * 30 }],
			})),
		};
		try {
			for (const [index, account] of accounts.entries()) {
				await writeSessionQuotaEntry(`ses_${index}`, { accountKey: createUsageAccountKey(account), snapshot: createTuiQuotaSnapshot({
					fingerprint: createUsageAccountFingerprint(account), source: "headers", accountIndex: index + 1,
					limits: [{ label: "5h", leftPercent: index === 0 ? 95 : 15 }],
				}) }, dir);
			}
			const cachePath = getTuiQuotaOverviewCachePath(dir);
			await writeTuiQuotaOverviewSnapshot(snapshot, cachePath);
			const h = harness(dir);
			await tuiModule.tui(h.api, undefined, {} as TuiPluginMeta);
			const render = h.plugin()?.slots["session_prompt_right"];
			if (!render) throw new Error("missing prompt slot");
			const scope = createStorageScope();
			const nodes = scope(() => {
				setStoragePathDirect(join(dir, "accounts.json"));
				return ["ses_0", "ses_1", "ses_new"].map((id) => render({}, { session_id: id }) as { content: string });
			});
			await vi.waitFor(() => expect(nodes.map((node) => node.content)).toEqual(Array(3).fill("5h 65%")));
			await writeTuiQuotaOverviewSnapshot({ ...snapshot, accounts: snapshot.accounts.map((row) => row.index === 2
				? { ...row, fetchedAt: Date.now() + 1, limits: [{ label: "5h", windowMinutes: 300, leftPercent: 10 }] }
				: row) }, cachePath);
			await scope(() => vi.advanceTimersByTimeAsync(1_000));
			await scope(() => vi.waitFor(() => expect(nodes.map((node) => node.content)).toEqual(Array(3).fill("5h 45%"))));
		} finally {
			for (const cleanup of mocks.cleanups.splice(0)) cleanup();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("stops the slot renderer once the registry calls the plugin's dispose hook", async () => {
		vi.useFakeTimers();
		const h = harness();
		await tuiModule.tui(h.api, undefined, {} as TuiPluginMeta);
		const plugin = h.plugin();
		expect(plugin).toBeDefined();
		expect(typeof plugin!.dispose).toBe("function");
		const render = plugin!.slots["session_prompt_right"]!;
		expect(render({}, { session_id: "s" })).not.toBeNull();
		plugin!.dispose!();
		expect(render({}, { session_id: "s" })).toBeNull();
	});

	it("unregisters the command and stops the slot on plugin teardown", async () => {
		vi.useFakeTimers();
		const h = harness();
		await tuiModule.tui(h.api, undefined, {} as TuiPluginMeta);
		for (const dispose of h.disposers) dispose();
		expect(h.commandDispose).toHaveBeenCalledTimes(1);
		expect(h.plugin()!.slots["session_prompt_right"]!({}, { session_id: "s" })).toBeNull();
	});
});
