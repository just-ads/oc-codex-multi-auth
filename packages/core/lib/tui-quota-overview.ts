/**
 * Gather every account's quota for the pool-wide status line.
 *
 * Reads `/wham/usage` for each distinct account on a bounded interval. The
 * pool-scoped cache also receives newer readings from model response headers.
 *
 * The cache is what keeps this cheap. A reader takes a snapshot that is still
 * fresh rather than issuing its own requests, so N terminals open on the same
 * pool cost one round of requests between them rather than N, and a terminal
 * that has just started renders immediately instead of showing nothing while
 * seven accounts are queried one after another.
 */

import {
	createUsageAccountFingerprint,
	deduplicateUsageAccountIndices,
	ensureCodexUsageAccessToken,
	fetchCodexUsage,
	getUsageLeftPercent,
	isCodexCredentialFailure,
	hasUsageWindow,
	parseCodexUsagePayload,
	resolveCodexUsageAccountId,
	summarizeCodexErrorMessage,
	type CodexUsageSummary,
	type LimitWindow,
} from "./codex-usage.js";
import { creditsLedger, getCreditsAccountKey, hasSpendableCredits } from "./codex-credits.js";
import { logDebug, maskString } from "./logger.js";
import { refreshErrorCode, type RefreshErrorCode } from "./refresh-error.js";
import type { QuotaOverviewAccount } from "./quota-overview.js";
import { dirname } from "node:path";
import { getStoragePath, loadAccounts, type AccountStorageV3 } from "./storage.js";
import {
	isFreshTuiQuotaSnapshot,
	readTuiQuotaOverviewSnapshot,
	getTuiQuotaOverviewCachePath,
	mergeTuiQuotaOverviewAccounts,
	TUI_QUOTA_CACHE_VERSION,
	type TuiQuotaOverviewAccount,
	type TuiQuotaOverviewSnapshot,
	type TuiQuotaSnapshot,
} from "./tui-quota-cache.js";

/**
 * Accounts queried at once. Matches the quota monitor's own limit: this talks
 * to the same endpoint with the same credentials, and a pool of a dozen seats
 * should not arrive as a dozen simultaneous requests.
 */
const MAX_CONCURRENCY = 2;

function toOverviewLimit(window: LimitWindow, label: string) {
	return {
		label,
		leftPercent: getUsageLeftPercent(window.usedPercent) ?? null,
		usedPercent: window.usedPercent,
		windowMinutes: window.windowMinutes,
		resetAtMs: window.resetAtMs,
	};
}

/**
 * Reduce one account's usage document to what the status line needs.
 *
 * Only the primary and secondary windows are kept. Code-review and the other
 * additional quotas do not govern ordinary model requests, so counting them
 * would let a spent code-review allowance report an account as unusable for
 * work it can still do.
 */
export function toOverviewAccount(params: {
	fingerprint: string;
	index: number;
	usage: CodexUsageSummary;
	email?: string;
	label?: string;
}): TuiQuotaOverviewAccount {
	const limits = [
		{ window: params.usage.primary, label: "5h" },
		{ window: params.usage.secondary, label: "weekly" },
	]
		.filter(({ window }) => hasUsageWindow(window))
		.map(({ window, label }) => toOverviewLimit(window, label));
	const resetCredits = params.usage.resetCredits;
	return {
		fingerprint: params.fingerprint,
		index: params.index,
		email: params.email?.trim() || undefined,
		// Only a label the user set, never the accountId/organizationId
		// fallbacks other surfaces use: those identify an account without
		// naming it, and a 36-character UUID on a status line names nothing.
		label: params.label?.trim() || undefined,
		planType: params.usage.planType ?? undefined,
		// `applicableNow` is the count that can be redeemed against a window
		// that is actually spent, which is the only one worth showing beside a
		// percentage. It falls back to the banked total only when the server
		// stated a count this build could not read.
		resetCredits:
			resetCredits?.applicableNow ?? resetCredits?.available ?? undefined,
		resetCreditsApplicable: resetCredits?.applicableNow ?? null,
		// Kept only when there is something to spend, so a snapshot of
		// subscription accounts does not carry a zero balance per account.
		...(hasSpendableCredits(params.usage.creditsBalance)
			? { credits: params.usage.creditsBalance ?? undefined }
			: {}),
		limits,
	};
}

type OverviewFetchResult =
	| { reading: TuiQuotaOverviewAccount }
	| { error: string; credential: boolean; reason: RefreshErrorCode };

async function fetchOverviewAccount(
	storage: AccountStorageV3,
	index: number,
	readOnly: boolean,
): Promise<OverviewFetchResult | undefined> {
	const account = storage.accounts[index];
	if (!account) return undefined;
	try {
		if (readOnly && (!account.accessToken || (account.expiresAt ?? 0) <= Date.now() + 30_000)) {
			return { error: "no unexpired access token", credential: true, reason: "credentials" };
		}
		const accessToken = readOnly
			? account.accessToken
			: (await ensureCodexUsageAccessToken({ storage, account })).accessToken;
		if (!accessToken) return undefined;
		const accountId = resolveCodexUsageAccountId({
			account,
			accessToken,
		});
		if (!accountId) {
			return { error: "could not resolve account id (re-login may be required)", credential: true, reason: "credentials" };
		}
		const usage = parseCodexUsagePayload(
			await fetchCodexUsage({
				accountId,
				accessToken,
				organizationId: account.organizationId,
				normalizeAccountErrors: true,
			}),
		);
		if (!readOnly) creditsLedger.record(getCreditsAccountKey(account), usage.creditsBalance);
		return {
			reading: toOverviewAccount({
				fingerprint: createUsageAccountFingerprint(account),
				index: index + 1,
				usage,
				email: account.email,
				label: account.accountLabel,
			}),
		};
	} catch (error) {
		const credential = isCodexCredentialFailure(error);
		const reason = credential ? "credentials" : refreshErrorCode(error);
		if (readOnly) return { error: reason, credential, reason };
		// The refresh endpoint's error body can echo token material, so the
		// reason is masked before it is written to a shared cache file.
		const message = maskString(
			summarizeCodexErrorMessage(error instanceof Error ? error.message : String(error)),
		);
		logDebug(`Failed to fetch pool quota for one account: ${message}`);
		return { error: message, credential, reason };
	}
}

/** Read one Desktop row without rotating credentials or writing shared state. */
export function fetchReadOnlyOverviewAccount(storage: AccountStorageV3, index: number) {
	return fetchOverviewAccount(storage, index, true);
}

export async function fetchTuiQuotaOverview(params: {
	cachePath?: string;
	force?: boolean;
	now?: number;
} & ({ readOnly: true; loadStorage: () => Promise<AccountStorageV3 | null>; previous?: TuiQuotaOverviewSnapshot } |
	{ readOnly?: false; loadStorage?: () => Promise<AccountStorageV3 | null> })): Promise<TuiQuotaOverviewSnapshot | undefined> {
	const now = params.now ?? Date.now();
	const cachePath = params.cachePath ?? getTuiQuotaOverviewCachePath(dirname(getStoragePath()));
	const cached = (params.readOnly ? params.previous : undefined) ?? await readTuiQuotaOverviewSnapshot(cachePath);
	const storage = await (params.loadStorage ?? loadAccounts)();
	if (!storage || storage.accounts.length === 0) return undefined;

	const indices = deduplicateUsageAccountIndices(storage);
	const currentRows = (snapshot: TuiQuotaOverviewSnapshot) => {
		const byId = new Map(snapshot.accounts.map((row) => [row.fingerprint, row]));
		const accounts = indices.flatMap((index) => {
			const account = storage.accounts[index];
			const row = account && byId.get(createUsageAccountFingerprint(account));
			return row ? [{ ...row, index: index + 1 }] : [];
		});
		return { ...snapshot, accounts, fetchedAt: accounts.length ? Math.min(...accounts.map(row => row.fetchedAt ?? snapshot.fetchedAt)) : snapshot.fetchedAt };
	};
	const previousPool = cached && currentRows(cached);
	// A fresh header for a single seat must not suppress polling the others.
	if (!params.force && previousPool?.accounts.length && previousPool.accounts.length === indices.length &&
		previousPool.accounts.every(row => row.limits.length) && isFreshTuiQuotaSnapshot(previousPool, now)) return previousPool;
	const accounts: TuiQuotaOverviewAccount[] = [];
	// Set when an account this pass could not fetch keeps its previous
	// reading instead of dropping out of the snapshot.
	let carriedOver = false;
	for (let offset = 0; offset < indices.length; offset += MAX_CONCURRENCY) {
		const chunk = indices.slice(offset, offset + MAX_CONCURRENCY);
		const results = await Promise.all(
			chunk.map(async (index) => {
				const result = await fetchOverviewAccount(storage, index, params.readOnly === true);
				if (result && "reading" in result) result.reading.fetchedAt = params.now ?? Date.now();
				return result;
			}),
		);
		for (const [position, result] of results.entries()) {
			if (result && "reading" in result) {
				accounts.push(result.reading);
				continue;
			}
			// A failed fetch must not drop the account out of the snapshot: the
			// pool would be judged on a subset, and one transient error on the
			// only account with headroom would flip the line to "fully spent"
			// and surface the resets screen wrongly. The cached reading is reused
			// only for the SAME credential fingerprint, so a changed pool never inherits a
			// stranger's numbers - and the snapshot below keeps the older fetch
			// time so the reading is rendered stale rather than current.
			const index = chunk[position];
			const account =
				index === undefined ? undefined : storage.accounts[index];
			const previous =
				index === undefined || account === undefined
					? undefined
					: cached?.accounts.find(
							(candidate) =>
								candidate.fingerprint ===
									createUsageAccountFingerprint(account),
						);
			if (previous && index !== undefined) {
				// In the shared cache only dead credentials mark an account as
				// unable to serve requests. Desktop also marks transient failures
				// so an unsuccessful manual refresh shows its reading is stale.
				accounts.push({
					...previous,
					index: index + 1,
					fetchedAt: previous.fetchedAt ?? cached?.fetchedAt,
					...(result && "credential" in result && (params.readOnly || result.credential)
						? {
							readFailedAt: now,
							readFailedSince: previous.readFailedSince ?? previous.readFailedAt ?? now,
							readError: result.error,
						}
						: {}),
				});
				carriedOver = true;
			}
		}
	}
	// Never fall back to orphan rows from a previous pool membership.
	if (accounts.length === 0) return previousPool?.accounts.length ? previousPool : undefined;

	accounts.sort((left, right) => left.index - right.index);
	const snapshot: TuiQuotaOverviewSnapshot = {
		version: TUI_QUOTA_CACHE_VERSION,
		// A snapshot carrying a reused reading is only as fresh as that
		// reading, so it keeps the previous fetch time - the stale flag is how
		// the line says "part of this is not new" without dropping it.
		fetchedAt:
			carriedOver && cached ? Math.min(cached.fetchedAt, now) : now,
		accounts,
	};
	// Desktop snapshots can omit accounts with expired tokens. Do not replace
	// the shared snapshot or defer the server/TUI's credential-aware poll.
	if (params.readOnly) return snapshot;
	try {
		return currentRows(await mergeTuiQuotaOverviewAccounts(cachePath, accounts, now));
	} catch (error) {
		logDebug(
			`Failed to cache the pool quota snapshot: ${(error as Error).message}`,
		);
	}
	return snapshot;
}

/**
 * Fold the request path's live reading of one account into the polled pool.
 *
 * The pool is re-read on an interval, but the account currently serving
 * requests has its quota pushed from response headers after every single
 * response. Without this the line would show that account's numbers as they
 * were up to five minutes ago while the user watches their own requests spend
 * it - the one account whose figure a reader can check against their own
 * activity would be the one that looks wrong.
 *
 * Only a snapshot NEWER than the poll is merged, so a header reading left over
 * from before the poll cannot overwrite it with older numbers.
 */
export function mergeOverviewWithLatestAccount(
	snapshot: TuiQuotaOverviewSnapshot,
	latest: TuiQuotaSnapshot | undefined,
): TuiQuotaOverviewSnapshot {
	if (!latest || latest.fetchedAt <= snapshot.fetchedAt) return snapshot;
	if (latest.limits.length === 0) return snapshot;
	let merged = false;
	const accounts = snapshot.accounts.map((account) => {
		if (account.fingerprint !== latest.fingerprint) return account;
		// The snapshot's own time is its oldest reading, so the account's own
		// time is what the header reading has to beat.
		if (account.fetchedAt !== undefined && latest.fetchedAt <= account.fetchedAt) {
			return account;
		}
		merged = true;
		// A response that came back after the latest failed poll proves the
		// account works again. One from before it proves nothing about it.
		const recovered =
			account.readFailedAt === undefined || latest.fetchedAt > account.readFailedAt;
		return {
			...account,
			planType: latest.planType ?? account.planType,
			email: account.email ?? (latest.accountEmail?.trim() || undefined),
			limits: latest.limits,
			fetchedAt: latest.fetchedAt,
			...(recovered
				? { readFailedAt: undefined, readFailedSince: undefined, readError: undefined }
				: {}),
		};
	});
	return merged ? { ...snapshot, accounts } : snapshot;
}

export function toQuotaOverviewAccounts(
	snapshot: TuiQuotaOverviewSnapshot,
): QuotaOverviewAccount[] {
	return snapshot.accounts.map((account) => ({
		index: account.index,
		email: account.email,
		label: account.label,
		planType: account.planType,
		resetCredits: account.resetCredits,
		resetCreditsApplicable: account.resetCreditsApplicable,
		credits: account.credits,
		windows: account.limits.map((limit) => ({
			leftPercent: limit.leftPercent ?? undefined,
			exactLeftPercent: typeof limit.usedPercent === "number" && Number.isFinite(limit.usedPercent)
				? Math.max(0, Math.min(100, 100 - limit.usedPercent)) : undefined,
			resetAtMs: limit.resetAtMs,
		})),
	}));
}
