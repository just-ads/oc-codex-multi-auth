import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPluginRuntime } from "../packages/core/index-runtime.js";
import { AccountManager } from "../packages/core/lib/accounts.js";
import { loadAccounts, saveAccounts, setStoragePathDirect } from "../packages/core/lib/storage.js";
import * as storage from "../packages/core/lib/storage.js";
import { createStorageScope } from "../packages/core/lib/storage/state.js";
import { createCodexSwitchTool } from "../packages/server/tools/codex-switch.js";

vi.mock("../packages/core/lib/auto-update-checker.js", () => ({ checkAndNotify: vi.fn(async () => {}) }));
vi.mock("../packages/core/lib/quota-notifications.js", () => ({
	createQuotaMonitor: () => ({ start() {}, dispose() {}, async runNow() {} }),
}));
vi.mock("../packages/core/lib/config.js", async (original) => ({
	...await original<typeof import("../packages/core/lib/config.js")>(),
	loadPluginConfig: () => ({ startupPrewarm: false, startupPreflight: false }),
}));
// The loader normally selects the configured pool. Pin this runtime to the fixture.
vi.mock("../packages/core/lib/storage.js", async (original) => ({
	...await original<typeof import("../packages/core/lib/storage.js")>(), setStoragePath: vi.fn(),
}));
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>(), watchFile: vi.fn(), unwatchFile: vi.fn() }));

let directory: string;
let runtime: Awaited<ReturnType<typeof createPluginRuntime>>;
let run: ReturnType<typeof createStorageScope>;
const host = { type: "oauth", refresh: "FAKE_HOST_REFRESH", access: "FAKE_HOST_ACCESS", expires: 4e12 };
const load = (auth: typeof host | { type: string; key: string } = { type: "api", key: "FAKE_KEY" }) =>
	run(() => Reflect.apply(runtime.auth!.loader!, undefined, [async () => auth, {}]));
const switchToSecond = () => run(() => Reflect.apply(createCodexSwitchTool(runtime.toolContext).execute, undefined, [{ index: 2 }, { abort: new AbortController().signal }]));
const cache = () => runtime.toolContext.cachedAccountManagerRef.current;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "switch-race-"));
	vi.stubEnv("OPENCODE_STATE_DIR", directory);
	vi.stubEnv("CODEX_HOME", directory);
	vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in race fixture"); }));
	run = createStorageScope();
	runtime = await run(async () => {
		setStoragePathDirect(join(directory, "accounts.json"));
		await saveAccounts({ version: 3, activeIndex: 0, accounts: [0, 1].map(i => ({
			accountId: `FAKE_ID_${i}`, refreshToken: `FAKE_REFRESH_${i}`, accessToken: `FAKE_ACCESS_${i}`,
			expiresAt: 4e12, addedAt: 1, lastUsed: 1,
		})) });
		return createPluginRuntime({ directory });
	});
});
afterEach(async () => {
	await run(() => runtime.dispose());
	vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
	await rm(directory, { recursive: true, force: true });
});

it.each([false, true])("publishes the selected account on disk and in both serving refs (warm=%s)", async warm => {
	if (warm) await load();
	const previous = cache();
	try {
		await expect(switchToSecond()).resolves.toMatch(/Switched/i);
		expect((await run(loadAccounts))?.activeIndex).toBe(1);
		expect(cache()?.getCurrentAccount()?.index).toBe(1);
		expect(await runtime.toolContext.accountManagerPromiseRef.current).toBe(cache());
	} finally { previous?.disposeShutdownHandler(); }
});

it.each([false, true])("applies host OAuth during bootstrap (joins credential-free read=%s)", async join => {
	// Isolate the loader half of the upstream cold-switch test: the fork's
	// cold tool does not yet reserve a slot. Supply that pending disk read.
	const resume = Promise.withResolvers<void>();
	if (join) runtime.toolContext.accountManagerPromiseRef.current = run(async () => {
		await resume.promise;
		return AccountManager.loadFromDisk();
	});
	const loaded = load(host);
	resume.resolve();
	await loaded;
	expect(cache()?.hasRefreshToken(host.refresh)).toBe(true);
});

it.each(["switch", "reload"])("does not publish a paused %s read over a newer OAuth manager", async operation => {
	await load();
	const previous = cache();
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const read = AccountManager.loadFromDisk.bind(AccountManager);
	vi.spyOn(AccountManager, "loadFromDisk").mockImplementationOnce(async (...args) => {
		const snapshot = await read(...args);
		paused.resolve(); await resume.promise;
		return snapshot;
	});
	const pending = operation === "switch" ? switchToSecond() : run(() => runtime.toolContext.reloadCachedAccountManager());
	await paused.promise;
	let fresh: AccountManager | null = null;
	try {
		run(() => runtime.toolContext.invalidateAccountManagerCache());
		await load(host);
		fresh = cache();
		expect(fresh?.hasRefreshToken(host.refresh)).toBe(true);
		resume.resolve();
		await pending;
		expect(cache()?.hasRefreshToken(host.refresh), "serving cache lost the host OAuth credential").toBe(true);
		expect(cache() === fresh).toBe(true);
		expect(await runtime.toolContext.accountManagerPromiseRef.current === fresh).toBe(true);
	} finally {
		resume.resolve(); await pending;
		fresh?.disposeShutdownHandler();
		previous?.disposeShutdownHandler();
	}
});

it("joins a real cold Server switch without losing the selection or the OAuth fallback", async () => {
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const read = AccountManager.loadFromDisk.bind(AccountManager);
	vi.spyOn(AccountManager, "loadFromDisk").mockImplementationOnce(async () => {
		const snapshot = await read();
		paused.resolve(); await resume.promise;
		return snapshot;
	});
	const switched = switchToSecond();
	await paused.promise;
	const bootstrap = load(host);
	resume.resolve();
	await Promise.all([switched, bootstrap]);
	expect(cache()?.getCurrentAccount()?.index).toBe(1);
	expect(cache()?.hasRefreshToken(host.refresh)).toBe(true);
	expect(await runtime.toolContext.accountManagerPromiseRef.current).toBe(cache());
});

it("releases the reserved slot after a failed readback; the next bootstrap sees the committed switch", async () => {
	vi.spyOn(AccountManager, "loadFromDisk").mockRejectedValueOnce(new Error("FAKE_READ_ERROR"));
	await expect(switchToSecond()).rejects.toThrow("FAKE_READ_ERROR");
	expect(runtime.toolContext.accountManagerPromiseRef.current).toBeNull();
	expect(cache()).toBeNull();
	await load(host);
	expect(cache()?.getCurrentAccount()?.index).toBe(1);
	expect(cache()?.hasRefreshToken(host.refresh)).toBe(true);
});

it("rejects a picker result after an away-and-back pool change without writing", async () => {
	const picked = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<number>();
	vi.spyOn(runtime.toolContext, "promptAccountIndexSelection").mockImplementation(() => {
		picked.resolve(); return resume.promise;
	});
	const pending = run(() => Reflect.apply(createCodexSwitchTool(runtime.toolContext).execute, undefined, [{}, {}]));
	await picked.promise;
	run(() => {
		setStoragePathDirect(join(directory, "other.json"));
		setStoragePathDirect(join(directory, "accounts.json"));
	});
	resume.resolve(1);
	await expect(pending).rejects.toThrow(/pool changed/i);
	expect((await run(loadAccounts))?.activeIndex).toBe(0);
	expect(runtime.toolContext.accountManagerPromiseRef.current).toBeNull();
});

it("does not replace the manager patched in place by a confirmed reset", async () => {
	await load();
	const previous = cache();
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const read = AccountManager.loadFromDisk.bind(AccountManager);
	vi.spyOn(AccountManager, "loadFromDisk").mockImplementationOnce(async () => {
		const beforeReset = await read();
		paused.resolve(); await resume.promise;
		return beforeReset;
	});
	const pending = run(() => runtime.toolContext.reloadCachedAccountManager());
	await paused.promise;
	try { await run(() => runtime.toolContext.onResetRedeemed?.()); }
	finally { resume.resolve(); await pending; }
	expect(cache() === previous).toBe(true);
});

it("rejects a cancelled switch without keeping a load slot or changing selection", async () => {
	const controller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const transact = storage.withAccountStorageTransaction;
	vi.spyOn(storage, "withAccountStorageTransaction").mockImplementationOnce(async (write) => {
		entered.resolve(); await resume.promise;
		return transact(write);
	});
	const pending = run(() => Reflect.apply(createCodexSwitchTool(runtime.toolContext).execute, undefined,
		[{ index: 2 }, { abort: controller.signal }]));
	await entered.promise;
	const slot = runtime.toolContext.accountManagerPromiseRef.current;
	controller.abort(new Error("FAKE_CANCEL"));
	resume.resolve();
	await expect(pending).rejects.toThrow("FAKE_CANCEL");
	await expect(slot).rejects.toThrow(/retry/i);
	expect(runtime.toolContext.accountManagerPromiseRef.current).toBeNull();
	expect((await run(loadAccounts))?.activeIndex).toBe(0);
});
