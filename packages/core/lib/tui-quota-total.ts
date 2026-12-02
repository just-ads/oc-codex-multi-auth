import { createUsageAccountFingerprint } from "./codex-usage.js";
import type { AccountStorageV3 } from "./storage.js";
import { isFreshTuiQuotaSnapshot, type TuiQuotaOverviewSnapshot } from "./tui-quota-cache.js";
import type { CompactQuotaStatus } from "./tui-status.js";

/** Account rows shown by the pool, in current storage order. No orphan rows. */
export function selectTuiQuotaPoolRows(
	snapshot: TuiQuotaOverviewSnapshot,
	pool: AccountStorageV3,
): TuiQuotaOverviewSnapshot {
	const readings = new Map(snapshot.accounts.map((row) => [row.fingerprint, row]));
	const accounts = pool.accounts.flatMap((account, i) => {
		const row = readings.get(createUsageAccountFingerprint(account));
		return row ? [{ ...row, fetchedAt: row.fetchedAt ?? snapshot.fetchedAt,
			index: i + 1, email: account.email, label: account.accountLabel }] : [];
	});
	return {
		...snapshot,
		accounts,
		fetchedAt: accounts.length ? Math.min(...accounts.map((row) => row.fetchedAt)) : snapshot.fetchedAt,
	};
}

/** Prefer persisted rows on a tie, retaining an in-memory poll if its write failed. */
export function combineTuiQuotaOverviewReads(
	cached: TuiQuotaOverviewSnapshot | undefined,
	fallback: TuiQuotaOverviewSnapshot | undefined,
): TuiQuotaOverviewSnapshot | undefined {
	if (!cached || !fallback) return cached ?? fallback;
	const rows = new Map(fallback.accounts.map((row) => [row.fingerprint, { ...row, fetchedAt: row.fetchedAt ?? fallback.fetchedAt }]));
	for (const row of cached.accounts) {
		const fetchedAt = row.fetchedAt ?? cached.fetchedAt;
		if (fetchedAt >= (rows.get(row.fingerprint)?.fetchedAt ?? -Infinity)) rows.set(row.fingerprint, { ...row, fetchedAt });
	}
	return { ...cached, accounts: [...rows.values()] };
}

/** Same total as Desktop: each known nonexpired account reading has equal weight. */
export function toTuiQuotaTotal(snapshot: TuiQuotaOverviewSnapshot, now: number): CompactQuotaStatus {
	const limits = [{ windowMinutes: 300, label: "5h" }, { windowMinutes: 10080, label: "7d" }].flatMap((window) => {
		let sum = 0;
		let count = 0;
		for (const row of snapshot.accounts) {
			const limit = row.limits.find((reading) => reading.windowMinutes === window.windowMinutes);
			if (!limit || limit.leftPercent === null || (limit.resetAtMs !== undefined && limit.resetAtMs <= now)) continue;
			sum += limit.leftPercent;
			count++;
		}
		// Like Desktop, round only after taking the mean. The used preference
		// then complements that displayed remaining percentage as elsewhere.
		return count > 0 ? [{ ...window, leftPercent: Math.round(sum / count) }] : [];
	});
	return limits.length > 0
		? { type: "ready", limits, stale: !isFreshTuiQuotaSnapshot(snapshot, now), fetchedAt: snapshot.fetchedAt }
		: { type: "unavailable" };
}
