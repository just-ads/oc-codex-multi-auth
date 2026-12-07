import type { Plugin } from "@opencode/plugin";
import { describe, expect, it, vi } from "vitest";
import { acquireCore, adoptDesktopPoolChange, type CoreLease } from "../packages/core/activation.js";
import { AccountManager } from "../packages/core/lib/accounts.js";
import type { AccountStorageV3 } from "../packages/core/lib/storage/migrations.js";
import { createStorageScope, setStoragePathDirect } from "../packages/core/lib/storage/state.js";
import server from "../packages/server/index.js";

const { createV2Core } = vi.hoisted(() => ({ createV2Core: vi.fn() }));
vi.mock("../packages/core/lib/opencode-v2.js", () => ({ createV2Core }));
vi.mock("../packages/core/index-runtime.js", () => ({ createPluginRuntime: vi.fn() }));

function host(directory: string) {
	return { location: { directory } } as Plugin.Context;
}

function mockRuntime() {
	const stopBinding = vi.fn().mockResolvedValue(undefined);
	const runtime = {
		bind: vi.fn().mockResolvedValue(stopBinding),
		dispose: vi.fn().mockResolvedValue(undefined),
		run: (operation: () => unknown) => operation(),
		toolContext: {},
	};
	return { runtime, stopBinding };
}

describe("V2 Core activation", () => {
	it("Server acquires Core automatically and removes its own tools before releasing Core", async () => {
		const { runtime, stopBinding } = mockRuntime();
		createV2Core.mockReset().mockResolvedValue(runtime);
		const disposeTools = vi.fn(async () => { expect(stopBinding).not.toHaveBeenCalled(); });
		const transform = vi.fn(async () => ({ dispose: disposeTools }));
		const context = { ...host("/core-test/server-tools"), tool: { transform } } as unknown as Plugin.Context;
		const unload = await server.setup(context);
		expect(runtime.bind).toHaveBeenCalledExactlyOnceWith(context);
		expect(transform).toHaveBeenCalledOnce();
		await unload();
		expect(disposeTools).toHaveBeenCalledOnce();
		expect(runtime.dispose).toHaveBeenCalledOnce();
	});

	it("shares a runtime and hands off host registrations when the owner unloads", async () => {
		const { runtime, stopBinding } = mockRuntime();
		createV2Core.mockReset().mockResolvedValue(runtime);
		const server = host("/core-test/handoff");
		const desktop = host(server.location.directory);
		const [first, second] = await Promise.all([acquireCore(server), acquireCore(desktop)]);
		expect(createV2Core).toHaveBeenCalledTimes(1);
		expect(runtime.bind.mock.calls).toEqual([[server]]);
		expect(second.toolContext).toBe(first.toolContext);
		await Promise.all([first.release(), first.release()]);
		expect(stopBinding).toHaveBeenCalledTimes(1);
		expect(runtime.bind.mock.calls).toEqual([[server], [desktop]]);
		expect(runtime.dispose).not.toHaveBeenCalled();
		await second.release();
		expect(stopBinding).toHaveBeenCalledTimes(2);
		expect(runtime.dispose).toHaveBeenCalledTimes(1);
	});

	it("cleans up a failed first bind and lets a later activation retry", async () => {
		const first = mockRuntime().runtime;
		const second = mockRuntime().runtime;
		first.bind.mockRejectedValueOnce(new Error("host bind failed"));
		createV2Core.mockReset().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
		const coreHost = host("/core-test/retry");
		await expect(acquireCore(coreHost)).rejects.toThrow("host bind failed");
		expect(first.dispose).toHaveBeenCalledTimes(1);
		const lease = await acquireCore(coreHost);
		expect(second.bind).toHaveBeenCalledWith(coreHost);
		await lease.release();
		expect(second.dispose).toHaveBeenCalledTimes(1);
	});

	it("adopts committed selections and empty pools only in runtimes using that storage path", async () => {
		const path = "/core-test/shared/accounts.json";
		const pool: AccountStorageV3 = {
			version: 3,
			accounts: ["FAKE_REFRESH_FIRST", "FAKE_REFRESH_SELECTED"].map((refreshToken) => ({
				refreshToken, addedAt: 1, lastUsed: 1,
			})),
			activeIndex: 1,
		};
		function scopedRuntime(storagePath: string) {
			const run = createStorageScope();
			run(() => setStoragePathDirect(storagePath));
			const initialManager = run(() => new AccountManager(undefined, { ...pool, activeIndex: 0 }));
			const cachedAccountManagerRef: { current: AccountManager | null } = { current: initialManager };
			const initialPromise = Promise.resolve(initialManager);
			const accountManagerPromiseRef: { current: Promise<AccountManager> | null } = { current: initialPromise };
			const clear = () => {
				cachedAccountManagerRef.current?.disposeShutdownHandler();
				cachedAccountManagerRef.current = null;
				accountManagerPromiseRef.current = null;
			};
			const toolContext = { cachedAccountManagerRef, accountManagerPromiseRef, invalidateAccountManagerCache: vi.fn(clear) };
			return { ...mockRuntime().runtime, run, toolContext, initialManager, initialPromise, clear };
		}
		const matching = [scopedRuntime(path), scopedRuntime(path)];
		const other = scopedRuntime("/core-test/other/accounts.json");
		const runtimes = [...matching, other];
		const leases: CoreLease[] = [];
		createV2Core.mockReset();
		try {
			for (const [index, runtime] of runtimes.entries()) {
				createV2Core.mockResolvedValueOnce(runtime);
				leases.push(await acquireCore(host(`/core-test/adopt-${index}`)));
			}

			adoptDesktopPoolChange(path, pool);
			const assertUntouched = () => {
				const ctx = other.toolContext;
				expect(ctx.invalidateAccountManagerCache).not.toHaveBeenCalled();
				expect(ctx.cachedAccountManagerRef.current).toBe(other.initialManager);
				expect(ctx.accountManagerPromiseRef.current).toBe(other.initialPromise);
			};
			for (const { toolContext: ctx, initialManager } of matching) {
				expect(ctx.invalidateAccountManagerCache).toHaveBeenCalledExactlyOnceWith(undefined);
				const manager = ctx.cachedAccountManagerRef.current;
				expect(manager).not.toBe(initialManager);
				expect(manager?.getActiveIndex()).toBe(1);
				expect(manager?.getCurrentAccount()?.refreshToken).toBe("FAKE_REFRESH_SELECTED");
				expect(await ctx.accountManagerPromiseRef.current).toBe(manager);
			}
			assertUntouched();

			adoptDesktopPoolChange(path, { version: 3, accounts: [], activeIndex: 0 }, pool.accounts);
			for (const { toolContext: ctx } of matching) {
				expect(ctx.invalidateAccountManagerCache).toHaveBeenCalledTimes(2);
				expect(ctx.invalidateAccountManagerCache).toHaveBeenLastCalledWith(pool.accounts);
				const manager = ctx.cachedAccountManagerRef.current;
				expect(manager?.getAccountCount()).toBe(0);
				expect(manager?.getCurrentAccount()).toBeNull();
				expect(await ctx.accountManagerPromiseRef.current).toBe(manager);
			}
			assertUntouched();
		} finally {
			for (const runtime of runtimes) runtime.run(runtime.clear);
			await Promise.all(leases.map((lease) => lease.release()));
		}
	});
});
