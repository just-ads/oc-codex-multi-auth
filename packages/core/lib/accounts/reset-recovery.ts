import type { AccountManager, ManagedAccount } from "../accounts.js";
import { observeResetRotationState } from "../rotation.js";
import { withAccountStorageTransaction, type AccountMetadataV3 } from "../storage.js";
import { getWorkspaceIdentityKey } from "../storage/identity.js";
import { getStoragePath } from "../storage/state.js";
import { observeResetEvidence, QUOTA_EVIDENCE } from "./reset-evidence.js";
import { clearUnchangedRecoveryState, type StaleStateAccount } from "./stale-state.js";

function snapshot(account: StaleStateAccount): StaleStateAccount {
	return { rateLimitResetTimes: { ...account.rateLimitResetTimes }, coolingDownUntil: account.coolingDownUntil,
		cooldownReason: account.cooldownReason, quotaExhaustedUntil: account.quotaExhaustedUntil,
		quotaExhaustedStampAt: account.quotaExhaustedStampAt };
}

// The retained disk evidence (e.g. a concurrent writer's 429) must affect
// selection immediately, even if this process hasn't reloaded the pool.
function adoptRemainingBlocks(account: ManagedAccount, record: AccountMetadataV3) {
	for (const [key, reset] of Object.entries(record.rateLimitResetTimes ?? {})) {
		if (reset !== undefined && reset > (account.rateLimitResetTimes[key] ?? 0)) account.rateLimitResetTimes[key] = reset;
	}
	if ((record.coolingDownUntil ?? 0) > (account.coolingDownUntil ?? 0)) {
		account.coolingDownUntil = record.coolingDownUntil;
		account.cooldownReason = record.cooldownReason;
	}
	if ((record.quotaExhaustedUntil ?? 0) > (account.quotaExhaustedUntil ?? 0)) {
		account.quotaExhaustedUntil = record.quotaExhaustedUntil;
		account.quotaExhaustedStampAt = record.quotaExhaustedStampAt;
		delete account.quotaExhaustedClearedAt;
	}
}

/** Observe immediately before the POST; apply only after confirmed redemption. */
export function observeResetRecovery(target: AccountMetadataV3, manager?: () => AccountManager | null, retired?: AccountManager | null) {
	const path = getStoragePath();
	const identity = getWorkspaceIdentityKey(target);
	const findLive = () => manager?.()?.getAccountByWorkspaceIdentity(identity);
	const previous = retired?.getAccountByWorkspaceIdentity(identity);
	const live = findLive() ?? previous;
	const index = live?.index;
	const resetRotation = index === undefined ? undefined : observeResetRotationState(index);
	const accounts = new Set([live, previous].filter((account): account is ManagedAccount => !!account));
	const observations = [snapshot(target), ...Array.from(accounts, snapshot)];
	const keys = [QUOTA_EVIDENCE, ...observations.flatMap(observed => Object.keys(observed.rateLimitResetTimes ?? {}))];
	const checks = Array.from(accounts, account => observeResetEvidence(account, keys));
	function clear(account: StaleStateAccount) {
		let changed = false;
		for (const observed of observations) {
			const eligible = snapshot(observed);
			for (const key of Object.keys(eligible.rateLimitResetTimes ?? {})) {
				if (checks.some(unchanged => !unchanged(key))) delete eligible.rateLimitResetTimes?.[key];
			}
			if (checks.some(unchanged => !unchanged(QUOTA_EVIDENCE))) delete eligible.quotaExhaustedUntil;
			const cleared = clearUnchangedRecoveryState(account, eligible);
			if (cleared?.quotaExhaustedUntil !== undefined) {
				// A stamp acquired during the POST predates the commit but must
				// survive the next manager save's on-disk tombstone check.
				account.quotaExhaustedClearedAt = cleared.quotaExhaustedStampAt ?? 0;
			}
			if (cleared) changed = true;
		}
		return changed;
	}
	return () => withAccountStorageTransaction(async (pool, persist) => {
		if (getStoragePath() !== path) throw new Error("Account storage location changed");
		if (!pool) throw new Error("Account storage is unavailable");
		const record = pool.accounts.find(account => getWorkspaceIdentityKey(account) === identity);
		if (!record || record.enabled === false) return false;
		let changed = clear(record);
		if (changed) await persist(pool);
		// Still holding the storage lock. A queued save takes its snapshot
		// after this point; a completed save was already included in record.
		const current = findLive();
		if (current) accounts.add(current);
		for (const account of accounts) {
			if (getWorkspaceIdentityKey(account) !== identity) continue;
			if (clear(account)) changed = true;
			adoptRemainingBlocks(account, record);
		}
		const currentIndex = current?.index ?? (!manager?.() ? pool.accounts.indexOf(record) : undefined);
		if (currentIndex === index && resetRotation?.()) changed = true;
		return changed;
	});
}
