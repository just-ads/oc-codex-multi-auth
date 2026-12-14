import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { acquireCore } from "../packages/core/activation.js";
import { setupDesktopQuota } from "../packages/core/desktop-quota.js";
import { createPluginRuntime } from "../packages/core/index-runtime.js";
import { AccountManager } from "../packages/core/lib/accounts.js";
import { AUTH_FAILURE_DISABLE_NOTE_MARKER, WORKSPACE_DEACTIVATED_NOTE_MARKER } from "../packages/core/lib/accounts/state.js";
import { saveAccounts, withAccountStorageTransaction, type AccountStorageV3 } from "../packages/core/lib/storage.js";
import { createStorageScope, getStoragePath, setStoragePath, setStoragePathDirect } from "../packages/core/lib/storage/state.js";
import { createCodexEnableTool } from "../packages/server/tools/codex-enable.js";

// Only the V2 host binding is stubbed: use the real scoped runtime and its
// invalidation callback, and the real Desktop adoption and RPC handlers.
vi.mock("../packages/core/lib/opencode-v2.js", () => ({
	createV2Core: async (directory: string, factory: typeof createPluginRuntime) => {
		const run = createStorageScope();
		const runtime = await run(() => factory({ directory, deferHostAuth: true }));
		return { run, toolContext: runtime.toolContext, bind: async () => () => {}, dispose: () => run(runtime.dispose) };
	},
}));
vi.mock("../packages/core/lib/quota-notifications.js", () => ({
	createQuotaMonitor: () => ({ start() {}, dispose() {}, runNow: async () => {} }),
}));

const now = 1_800_000_000_000;
const debounce = 60_000;
const note = "Reviewed by operator.";
let directory: string;
let poolPath: string;
let run: ReturnType<typeof createStorageScope>;
const cleanup: Array<() => void | Promise<void>> = [];

function fixture(): AccountStorageV3 {
	return {
		version: 3, activeIndex: 1, activeIndexByFamily: { codex: 1 },
		accounts: ["FIRST", "SECOND"].map((slot) => ({
			accountId: `FAKE_${slot}`, refreshToken: `FAKE_REFRESH_${slot}`,
			addedAt: now - 1_000, lastUsed: now - 1_000, accountNote: note,
		})),
	};
}

async function disk(path = poolPath): Promise<AccountStorageV3> {
	return JSON.parse(await readFile(path, "utf8")) as AccountStorageV3;
}

async function managerAt(runInPool = run) {
	const manager = await runInPool(() => AccountManager.loadFromDisk());
	cleanup.push(() => runInPool(async () => {
		manager.disposeShutdownHandler(true);
		await manager.flushPendingSave();
	}));
	return manager;
}

beforeEach(async () => {
	// Use a fake clock and debounce; leave storage lock and fs timing real.
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	vi.setSystemTime(now);
	vi.stubEnv("CODEX_AUTH_PER_PROJECT_ACCOUNTS", "1");
	vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected network request"); }));
	directory = await mkdtemp(join(tmpdir(), "upstream-337-"));
	await writeFile(join(directory, "package.json"), "{}");
	run = createStorageScope();
	poolPath = run(() => { setStoragePath(directory); return getStoragePath(); });
	await mkdir(dirname(poolPath), { recursive: true });
	await run(() => saveAccounts(fixture()));
});

afterEach(async () => {
	try {
		for (const dispose of cleanup.splice(0).reverse()) await dispose();
		await rm(directory, { recursive: true, force: true });
		await rm(poolPath, { force: true });
	} finally {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		vi.useRealTimers();
	}
});

it("persists a queued disable even if its manager retires while the write waits", async () => {
	const outgoing = await managerAt();
	const successor = await managerAt();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const holder = run(() => withAccountStorageTransaction(async () => {
		entered.resolve();
		await release.promise;
	}));
	await entered.promise;
	let flush: Promise<void> | undefined;
	try {
		expect(outgoing.disableAccountsByWorkspaceIdentity(outgoing.getAccountAt(0)!)).toBe(1);
		outgoing.markAccountCoolingDown(outgoing.getAccountAt(1)!, debounce, "network-error");
		outgoing.saveToDiskDebounced(debounce);
		flush = run(() => outgoing.flushPendingSave());
		outgoing.disposeShutdownHandler();
	} finally {
		release.resolve();
		await holder;
		await flush;
	}
	const stored = await disk();
	expect(stored).toMatchObject({ activeIndex: 1, activeIndexByFamily: { codex: 1 } });
	expect(stored.accounts[1]).toMatchObject({ cooldownReason: "network-error", coolingDownUntil: now + debounce });
	expect.soft(stored.accounts[0]).toMatchObject({ enabled: false, accountNote: `${note} ${WORKSPACE_DEACTIVATED_NOTE_MARKER}` });
	expect.soft(successor.getSelectionExplainability("codex")[0]).toMatchObject({ enabled: false, eligible: false });
});

it.each([false, true])("does not disable a re-login with the same workspace ID (retired: %s)", async (retired) => {
	const outgoing = await managerAt();
	expect(outgoing.disableAccountsByWorkspaceIdentity(outgoing.getAccountAt(0)!)).toBe(1);
	outgoing.saveToDiskDebounced(debounce);
	if (retired) outgoing.disposeShutdownHandler();
	const storage = await disk();
	Object.assign(storage.accounts[0]!, { refreshToken: "FAKE_RELOGIN", tokenRotatedAt: now });
	await run(() => saveAccounts(storage));
	const successor = await managerAt();
	await run(() => outgoing.flushPendingSave());
	expect((await disk()).accounts[0]).toMatchObject({ refreshToken: "FAKE_RELOGIN", accountNote: note });
	expect((await disk()).accounts[0]?.enabled).not.toBe(false);
	expect(successor.getSelectionExplainability("codex")[0]).toMatchObject({ enabled: true, eligible: true });
});

it("delivers a committed live-manager disable to a loaded same-pool peer", async () => {
	const writer = await managerAt();
	const peer = await managerAt();
	expect(peer.getSelectionExplainability("codex")[0]?.eligible).toBe(true);
	expect(writer.disableAccountsByWorkspaceIdentity(writer.getAccountAt(0)!)).toBe(1);
	await run(() => writer.saveToDisk());
	expect((await disk()).accounts[0]?.enabled).toBe(false);
	expect(peer.getSelectionExplainability("codex")[0]).toMatchObject({ enabled: false, eligible: false });
});

it("keeps late evidence in the originating pool even if the ambient path changes", async () => {
	const outgoing = await managerAt();
	outgoing.disposeShutdownHandler();
	const other = join(directory, "other-accounts.json");
	await run(async () => { setStoragePathDirect(other); await saveAccounts(fixture()); });
	const otherManager = await managerAt();
	expect(outgoing.disableAccountsByWorkspaceIdentity(outgoing.getAccountAt(0)!)).toBe(1);
	outgoing.markAccountCoolingDown(outgoing.getAccountAt(1)!, debounce, "network-error");
	await run(() => outgoing.saveToDisk());
	const foreign = await disk(other);
	expect(foreign.accounts[0]?.enabled).not.toBe(false);
	expect(otherManager.getSelectionExplainability("codex")[0]?.eligible).toBe(true);
	expect.soft(foreign.accounts[1]).not.toHaveProperty("coolingDownUntil");
	const origin = await disk();
	expect.soft(origin.accounts[0]?.enabled).toBe(false);
	expect.soft(origin.accounts[1]?.coolingDownUntil).toBe(now + debounce);
});

it("does not let a queued disable undo an explicit Agent enable of an already enabled row", async () => {
	const runtime = await run(() => createPluginRuntime({ directory, deferHostAuth: true }));
	cleanup.push(() => run(runtime.dispose));
	const manager = await managerAt();
	runtime.toolContext.cachedAccountManagerRef.current = manager;
	runtime.toolContext.accountManagerPromiseRef.current = Promise.resolve(manager);
	const account = manager.getAccountAt(0)!;
	manager.markAccountCoolingDown(account, debounce, "auth-failure");
	expect(manager.disableAccountsWithSameRefreshToken(account)).toBe(1);
	manager.saveToDiskDebounced(debounce);
	const tool = createCodexEnableTool(runtime.toolContext);
	const result = await run(() => tool.execute({ index: 1 }, {} as never));
	expect(result).toMatch(/all .* enabled|already enabled/i);
	await run(() => manager.flushPendingSave());
	const saved = (await disk()).accounts[0];
	expect(manager.getSelectionExplainability("codex")[0]).toMatchObject({ cooldownReason: "auth-failure", coolingDownUntil: now + debounce });
	expect.soft(saved?.enabled).not.toBe(false);
	expect.soft(saved?.accountNote).toBe(note);
});

it("does not let a live peer's queued disable undo a successful Agent enable", async () => {
	const peer = await managerAt();
	expect(peer.disableAccountsWithSameRefreshToken(peer.getAccountAt(0)!)).toBe(1);
	peer.saveToDiskDebounced(debounce);
	const storage = await disk();
	Object.assign(storage.accounts[0]!, { enabled: false, accountNote: `${note} ${AUTH_FAILURE_DISABLE_NOTE_MARKER}` });
	await run(() => saveAccounts(storage));
	const runtime = await run(() => createPluginRuntime({ directory, deferHostAuth: true }));
	cleanup.push(() => run(runtime.dispose));
	const tool = createCodexEnableTool(runtime.toolContext);
	expect(await run(() => tool.execute({ index: 1 }, {} as never))).toMatch(/Enabled /);
	expect((await disk()).accounts[0]?.enabled).not.toBe(false);
	await run(() => peer.flushPendingSave());
	expect.soft((await disk()).accounts[0]?.enabled).not.toBe(false);
	expect.soft(peer.getSelectionExplainability("codex")[0]).toMatchObject({ enabled: true, eligible: true });
});

type DesktopHandlers = {
	quota: (input: object) => Promise<{ accounts: { accountTarget?: string }[] }>;
	updateAccount: (input: { index: number; target: string; action: "enable" }) => Promise<{ outcome: string }>;
};

it("does not deliver a manual enable to an old grant or bypass required scopes", async () => {
	const old = await managerAt();
	old.disableAccountsWithSameRefreshToken(old.getAccountAt(0)!);
	const pool = fixture();
	Object.assign(pool.accounts[0]!, { refreshToken: "FAKE_RELOGIN", enabled: false, oauthScope: "openid" });
	await run(() => saveAccounts(pool));
	const restricted = await managerAt();
	const runtime = await run(() => createPluginRuntime({ directory, deferHostAuth: true }));
	cleanup.push(() => run(runtime.dispose));
	expect(await run(() => createCodexEnableTool(runtime.toolContext).execute({ index: 1 }, {} as never))).toMatch(/Enabled /);
	for (const manager of [old, restricted]) {
		expect(manager.getSelectionExplainability("codex")[0]).toMatchObject({ enabled: false, eligible: false });
	}
});

it.each(["Agent", "Desktop"])("%s enable clears stale auth cooldown but preserves unrelated pending evidence", async (surface) => {
	let handlers: DesktopHandlers | undefined;
	const context = { location: { directory }, rpc: { register: async (_rpc: unknown, next: DesktopHandlers) => {
		handlers = next;
		return { dispose: () => {} };
	} } } as unknown as Plugin.Context;
	const lease = await acquireCore(context);
	cleanup.push(lease.release);
	const ctx = lease.toolContext!;
	const outgoing = await managerAt(lease.run);
	const enabledTarget = outgoing.getAccountAt(0)!;
	expect(outgoing.disableAccountsWithSameRefreshToken(enabledTarget)).toBe(1);
	outgoing.markAccountCoolingDown(enabledTarget, debounce, "auth-failure");
	const storage = fixture();
	Object.assign(storage.accounts[0]!, { enabled: false, accountNote: `${note} ${AUTH_FAILURE_DISABLE_NOTE_MARKER}`,
		cooldownReason: "auth-failure", coolingDownUntil: now + debounce });
	await run(() => saveAccounts(storage));
	ctx.cachedAccountManagerRef.current = outgoing;
	ctx.accountManagerPromiseRef.current = Promise.resolve(outgoing);
	expect(outgoing.disableAccountsWithSameRefreshToken(outgoing.getAccountAt(1)!)).toBe(1);
	outgoing.markAccountCoolingDown(outgoing.getAccountAt(1)!, 2 * debounce, "network-error");
	outgoing.saveToDiskDebounced(debounce);
	// Await invalidation's real retired-manager flush in both callers.
	const flushed = Promise.withResolvers<void>();
	const flush = outgoing.flushPendingSave.bind(outgoing);
	const spy = vi.spyOn(outgoing, "flushPendingSave").mockImplementationOnce(async () => {
		try { await flush(); flushed.resolve(); }
		catch (error) { flushed.reject(error); throw error; }
	});
	if (surface === "Agent") {
		expect(await lease.run(() => createCodexEnableTool(ctx).execute({ index: 1 }, {} as never))).toMatch(/Enabled /);
	} else {
		cleanup.push(await setupDesktopQuota(context));
		const target = (await handlers!.quota({})).accounts[0]?.accountTarget;
		expect(target).toBeTypeOf("string");
		expect(await handlers!.updateAccount({ index: 1, target: target!, action: "enable" })).toEqual({ outcome: "updated" });
	}
	expect(spy).toHaveBeenCalledOnce();
	await flushed.promise;
	const persisted = await disk();
	const next = await managerAt();
	expect(ctx.cachedAccountManagerRef.current).not.toBe(outgoing);
	expect(persisted.accounts[0]?.enabled).not.toBe(false);
	expect(persisted.accounts[0]?.accountNote).toBe(note);
	expect.soft(next.getSelectionExplainability("codex")[0]).toMatchObject({ eligible: true, cooldownReason: undefined });
	expect(persisted.accounts[1]).toMatchObject({ cooldownReason: "network-error", coolingDownUntil: now + 2 * debounce });
	expect.soft(persisted.accounts[1]?.enabled).toBe(false);

	// A newly observed auth failure on the same account is not the old block.
	vi.setSystemTime(now + 1);
	outgoing.markAccountCoolingDown(enabledTarget, debounce, "auth-failure");
	await lease.run(() => outgoing.saveToDisk());
	const afterFreshEvidence = await managerAt();
	expect(afterFreshEvidence.getSelectionExplainability("codex")[0]).toMatchObject({
		enabled: true, eligible: false, cooldownReason: "auth-failure", coolingDownUntil: now + debounce + 1,
	});
});
