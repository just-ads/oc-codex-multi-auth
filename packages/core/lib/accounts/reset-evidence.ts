import type { ManagedAccount } from "./state.js";

// A second 429 may leave the monotonic deadline numerically unchanged. Only
// track keys involved in a reset observation, not every model ever requested.
const generations = new WeakMap<ManagedAccount, Map<string, symbol>>();
export const QUOTA_EVIDENCE = "@subscription";

export function observeResetEvidence(account: ManagedAccount, keys: string[]) {
	const previous = generations.get(account);
	const before = new Map(keys.map(key => [key, previous?.get(key) ?? Symbol()]));
	generations.set(account, new Map(before));
	return (key: string) => generations.get(account)?.get(key) === before.get(key);
}

export function noteResetEvidence(account: ManagedAccount, key: string): void {
	const tracked = generations.get(account);
	if (tracked?.has(key)) tracked.set(key, Symbol());
}
