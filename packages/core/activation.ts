import type { Plugin } from "@opencode/plugin";
import type { createV2Core } from "./lib/opencode-v2.js";
import type { ToolContext } from "./lib/tool-context.js";
import { AccountManager } from "./lib/accounts.js";
import { logWarn } from "./lib/logger.js";
import type { AccountMetadataV3, AccountStorageV3 } from "./lib/storage/migrations.js";
import { getStoragePath } from "./lib/storage/state.js";

type Runtime = Awaited<ReturnType<typeof createV2Core>>;
type Binding = { holder: symbol; unbind: () => Promise<void> };
type Slot = {
	tail: Promise<void>;
	pending: number;
	holders: Map<symbol, Plugin.Context>;
	runtime?: Runtime;
	binding?: Binding;
};

// Version the shared in-process ABI, not the package version: Server and
// Desktop can resolve compatible Core implementations from separate installs.
const registryKey = Symbol.for("oc-codex-multi-auth.core.activation.v2");
const host = globalThis as typeof globalThis & { [registryKey]?: Map<string, Slot> };
const slots = host[registryKey] ??= new Map<string, Slot>();

/** A local commit is ignored by the file watcher (and keychain pools have no watcher).
 * Adopt the committed selection in every live V2 location using this pool. Call
 * outside the transaction's storage pin so each runtime resolves its own path. */
export function adoptDesktopPoolChange(path: string, pool: AccountStorageV3, cleared?: AccountMetadataV3[]) {
	for (const { runtime } of slots.values()) {
		runtime?.run(() => {
			const ctx = runtime.toolContext;
			if (!ctx || getStoragePath() !== path) return;
			ctx.invalidateAccountManagerCache(cleared);
			try {
				const manager = new AccountManager(undefined, pool);
				ctx.cachedAccountManagerRef.current = manager;
				ctx.accountManagerPromiseRef.current = Promise.resolve(manager);
			} catch {
				// Disk already committed. An invalidated manager reloads on next use.
				logWarn("Could not adopt updated Desktop account pool; will reload on next use");
			}
		});
	}
}

function transition<T>(key: string, operation: (slot: Slot) => Promise<T>): Promise<T> {
	let slot = slots.get(key);
	if (!slot) {
		slot = { tail: Promise.resolve(), pending: 0, holders: new Map() };
		slots.set(key, slot);
	}
	const current = slot;
	current.pending++;
	const result = current.tail.then(() => operation(current)).finally(() => {
		if (--current.pending === 0 && current.holders.size === 0) slots.delete(key);
	});
	current.tail = result.then(() => {}, () => {});
	return result;
}

export interface CoreLease {
	run: <T>(operation: () => T) => T;
	toolContext: ToolContext | undefined;
	release: () => Promise<void>;
}

/** Attach once per location, returning an independent, idempotent lease. */
export function acquireCore(context: Plugin.Context): Promise<CoreLease> {
	const { location } = context;
	const key = JSON.stringify(["workspaceID" in location ? location.workspaceID : null, location.directory]);
	const holder = Symbol();
	return transition(key, async (slot) => {
		if (!slot.runtime) {
			const [{ createV2Core }, { createPluginRuntime }] = await Promise.all([
				import("./lib/opencode-v2.js"), import("./index-runtime.js"),
			]);
			slot.runtime = await createV2Core(location.directory, createPluginRuntime);
		}
		const runtime = slot.runtime;
		try {
			if (!slot.binding) slot.binding = { holder, unbind: await runtime.bind(context) };
		} catch (error) {
			if (!slot.holders.size) {
				slot.runtime = undefined;
				await runtime.dispose();
			}
			throw error;
		}
		slot.holders.set(holder, context);
		let releasing: Promise<void> | undefined;
		return {
			run: runtime.run, toolContext: runtime.toolContext,
			release: () => releasing ??= transition(key, async (current) => {
				current.holders.delete(holder);
				if (current.binding?.holder === holder) {
					const { unbind } = current.binding;
					current.binding = undefined;
					await unbind();
				}
				if (!current.holders.size) {
					current.runtime = undefined;
					await runtime.dispose();
				} else if (!current.binding) {
					// The host scopes registrations to the unloading plugin. Rebind
					// through a survivor, without restarting rotation or its timers.
					const errors: unknown[] = [];
					for (const [next, survivor] of current.holders) {
						try {
							current.binding = { holder: next, unbind: await runtime.bind(survivor) };
							return;
						} catch (error) { errors.push(error); }
					}
					throw new AggregateError(errors, "Could not transfer OpenCode Core registrations");
				}
			}),
		};
	});
}
