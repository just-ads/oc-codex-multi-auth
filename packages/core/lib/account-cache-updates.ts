import { AccountManager } from "./accounts.js";
import { captureStorageScope } from "./storage/state.js";
import type { ToolContext } from "./tool-context.js";

// One queue per runtime, never per process. Pin before enqueueing so even an
// asynchronous location change cannot redirect a flush or read to another pool.
export function createAccountCacheUpdates(refs: () => Pick<ToolContext, "cachedAccountManagerRef" | "accountManagerPromiseRef">,
	capture: () => () => boolean) {
	let tail = Promise.resolve();
	function enqueue<T>(update: () => Promise<T>, pool = captureStorageScope()) {
		return pool.run(() => {
			const result = tail.then(update);
			tail = result.then(() => {}, () => {});
			return result;
		});
	}
	const prepareAccountSwitch: ToolContext["prepareAccountSwitch"] = () => {
		const pool = captureStorageScope();
		const isCurrent = capture();
		return (write, signal) => enqueue(async () => {
			const check = () => {
				signal?.throwIfAborted();
				if (!isCurrent()) throw new Error("Account pool changed; retry the switch.");
			};
			check();
			const { cachedAccountManagerRef: cache, accountManagerPromiseRef: slot } = refs();
			while (!cache.current && slot.current) {
				const pending = slot.current;
				await pending.catch(() => {});
				check();
				if (slot.current === pending) break;
			}
			const previous = cache.current;
			let resolve!: (manager: AccountManager) => void;
			let reject!: (error: Error) => void;
			const reserved = new Promise<AccountManager>((yes, no) => { resolve = yes; reject = no; });
			void reserved.catch(() => {});
			const original = slot.current;
			if (!previous) slot.current = reserved;
			let selected: number | undefined;
			let published = false;
			try {
				const owns = () => cache.current === previous && slot.current === (previous ? original : reserved);
				const checkWrite = () => {
					check();
					if (!owns()) throw new Error("Account cache changed; retry the switch.");
				};
				const result = await write(checkWrite, index => {
					// Past the durable commit, cancellation can no longer undo selection.
					if (!isCurrent() || !owns()) throw new Error("Account pool changed during switch.");
					selected = index;
					previous?.disposeShutdownHandler();
					cache.current = null;
					slot.current = reserved;
				});
				if (selected !== undefined) {
					try { await previous?.flushPendingSave(); }
					catch (error) { previous?.saveToDiskDebounced(); throw error; }
					const loaded = await AccountManager.loadFromDisk();
					if (!isCurrent() || cache.current || slot.current !== reserved) {
						loaded.disposeShutdownHandler();
						return undefined;
					}
					if (loaded.getCurrentAccount()?.index !== selected) {
						loaded.disposeShutdownHandler();
						throw new Error("The saved switch could not be confirmed; retry.");
					}
					cache.current = loaded;
					slot.current = Promise.resolve(loaded);
					published = true;
					resolve(loaded);
				}
				return result;
			} finally {
				if (slot.current === reserved) slot.current = null;
				if (!published) reject(new Error("Account switch did not complete; retry."));
			}
		}, pool);
	};
	return { enqueue, prepareAccountSwitch };
}
