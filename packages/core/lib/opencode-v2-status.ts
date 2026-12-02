import { getCodexTuiGlyphMode, getCodexTuiMaskEmail, getCodexTuiMaskEmailInQuotaDetails, getQuotaDisplay, getQuotaStatus, loadPluginConfig } from "./config.js";
import { fetchTuiQuotaOverview, toQuotaOverviewAccounts } from "./tui-quota-overview.js";
import { readTuiQuotaOverviewSnapshot, isFreshTuiQuotaSnapshot, TUI_QUOTA_OVERVIEW_CACHE_FILE } from "./tui-quota-cache.js";
import { combineTuiQuotaOverviewReads, selectTuiQuotaPoolRows, toTuiQuotaTotal } from "./tui-quota-total.js";
import { formatPromptStatusText, formatQuotaDetailsText, formatQuotaCreditsStatusLines, formatQuotaOverviewStatusLines, formatQuotaResetsStatusLines, withStatusPrefix, type CompactQuotaStatus } from "./tui-status.js";
import { dirname, join } from "node:path";
import { getStoragePath, loadAccounts } from "./storage.js";
import { getCurrentProjectRoot } from "./storage/state.js";
import {
	createUsageAccountFingerprint,
	ensureCodexUsageAccessToken,
	fetchAccountSubscriptionDates,
	type CodexSubscriptionDates,
} from "./codex-usage.js";
import { resolveDisplayEmail } from "./account-display.js";
import { displayWidth, sanitizeDisplayText } from "./ui/display-text.js";

/** Same cadence as the V1 prompt status poll. */
const OVERVIEW_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
type PoolOverview = Awaited<ReturnType<typeof fetchTuiQuotaOverview>>;
const lastOverviewAttempt = new Map<string, { at: number; snapshot: PoolOverview }>();

const SUBSCRIPTION_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const subscriptionDateCache = new Map<string, { fetchedAt: number; dates: CodexSubscriptionDates }>();
const subscriptionDateRequests = new Map<string, Promise<CodexSubscriptionDates | null>>();

async function loadSubscriptionDates(pool: NonNullable<Awaited<ReturnType<typeof loadAccounts>>>) {
	const results: (CodexSubscriptionDates | null)[] = Array(pool.accounts.length).fill(null);
	let nextIndex = 0;
	const worker = async () => {
		while (nextIndex < pool.accounts.length) {
			const index = nextIndex++;
			const account = pool.accounts[index];
			if (!account) continue;
			const fingerprint = createUsageAccountFingerprint(account);
			const cached = subscriptionDateCache.get(fingerprint);
			if (cached && Date.now() - cached.fetchedAt < SUBSCRIPTION_REFRESH_INTERVAL_MS) {
				results[index] = cached.dates;
				continue;
			}
			let request = subscriptionDateRequests.get(fingerprint);
			if (!request) {
				request = (async () => {
					try {
						const credentials = await ensureCodexUsageAccessToken({ storage: pool, account });
						const dates = await fetchAccountSubscriptionDates(account, credentials.accessToken);
						if (!dates) return cached?.dates ?? null;
						subscriptionDateCache.set(fingerprint, { fetchedAt: Date.now(), dates });
						return dates;
					} catch {
						return cached?.dates ?? null;
					} finally {
						subscriptionDateRequests.delete(fingerprint);
					}
				})();
				subscriptionDateRequests.set(fingerprint, request);
			}
			results[index] = await request;
		}
	};
	await Promise.all(Array.from({ length: Math.min(2, pool.accounts.length) }, () => worker()));
	return results;
}


/** Test hook: forget when each pool was last fetched. */
export function resetV2StatusThrottle(): void {
	lastOverviewAttempt.clear();
	subscriptionDateCache.clear();
	subscriptionDateRequests.clear();
}

/**
 * The TUI asks for status every two seconds, and a pool snapshot can stay stale
 * indefinitely (a failing account keeps its older reading and fetch time). Gate
 * the network pass on the last attempt, not the last success, so a stale cache
 * reads the file instead of re-fetching every account on every poll. The last
 * fetched snapshot is kept in memory too: if writing it to the cache failed,
 * the file is older and must not win.
 */
async function loadPoolOverview(cachePath: string): Promise<PoolOverview> {
	const now = Date.now();
	const last = lastOverviewAttempt.get(cachePath);
	if (last !== undefined && now - last.at < OVERVIEW_REFRESH_INTERVAL_MS) {
		const cached = await readTuiQuotaOverviewSnapshot(cachePath);
		return combineTuiQuotaOverviewReads(cached, last.snapshot);
	}
	const entry: { at: number; snapshot: PoolOverview } = { at: now, snapshot: undefined };
	lastOverviewAttempt.set(cachePath, entry);
	entry.snapshot = await fetchTuiQuotaOverview({ cachePath, now });
	return entry.snapshot;
}

/** Format on the server so remote TUIs never need access to credentials. */
export async function readV2Status({ width }: { width: number }) {
	const config = loadPluginConfig();
	const status = getQuotaStatus(config);
	const quotaDisplay = getQuotaDisplay(config);
	const maskEmail = getCodexTuiMaskEmail(config);
	const glyphMode = getCodexTuiGlyphMode(config);
	const pool = await loadAccounts();
	const [snapshot, subscriptionDates] = pool?.accounts.length ? await Promise.all([
		loadPoolOverview(join(dirname(getStoragePath()), TUI_QUOTA_OVERVIEW_CACHE_FILE)), loadSubscriptionDates(pool),
	]) : [undefined, []];
	const overview = pool && snapshot ? selectTuiQuotaPoolRows(snapshot, pool) : undefined;
	const now = Date.now();
	const quota: CompactQuotaStatus = overview ? toTuiQuotaTotal(overview, now)
		: { type: pool?.accounts.length ? "unavailable" : "missing" };
	const active = overview?.accounts.find((row) => row.index === (pool?.activeIndex ?? -1) + 1);
	const fetchedAt = active?.fetchedAt ?? overview?.fetchedAt;
	const details: CompactQuotaStatus = active && fetchedAt !== undefined ? {
		type: "ready", limits: active.limits, stale: !isFreshTuiQuotaSnapshot({ fetchedAt }, now),
		source: "usage", fetchedAt, accountIndex: active.index, accountCount: pool?.accounts.length,
		accountEmail: active.email, accountLabel: active.label, planType: active.planType,
	} : { type: pool?.accounts.length ? "unavailable" : "missing" };
	// `width` is the raw terminal width the TUI reported; the formatters apply
	// their own single discount (`maxStatusChars` tiers, `maxOverviewStatusChars`
	// reserve), so it is passed through unadjusted — discounting it again here
	// would shrink the line twice.
	const prefix = status.prefix;
	const reservedChars = displayWidth(prefix);
	const activeText = formatPromptStatusText({ quota, width, reservedChars, quotaDisplay, maskEmail, glyphMode });
	const renderScreen = (screen: (typeof status.screens)[number]): string => {
		if (screen === "active") return activeText;
		if (!overview) return screen === "overview" ? activeText : "";
		const format = screen === "resets"
			? formatQuotaResetsStatusLines
			: screen === "credits" ? formatQuotaCreditsStatusLines : formatQuotaOverviewStatusLines;
		return format({
			accounts: toQuotaOverviewAccounts(overview), width, reservedChars, maxRows: status.rows,
			resetsMinUsedPercent: status.resetsMinUsedPercent,
			options: { ...status, names: status.accountNames, mode: quotaDisplay, maskEmail, now },
		}).join("\n");
	};
	// Like V1, rotate only among screens with something to say: the resets
	// screen is empty until the pool is spent and must not blank the line.
	const rendered = status.screens.map(renderScreen).filter((text) => text.length > 0);
	const current = rendered.length > 0
		? rendered[Math.floor(now / status.rotateMs) % rendered.length] ?? ""
		: "";
	// Like V1, the prefix names the provider on the first row and the other rows indent under it.
	const text = current ? withStatusPrefix(current.split("\n"), prefix).join("\n") : "";
	return {
		text,
		glyphMode,
		accountStorage: getCurrentProjectRoot() ? "project" as const : "global" as const,
		accounts: (pool?.accounts ?? []).map((account, index) => ({
			index: index + 1,
			label:
				sanitizeDisplayText(account.accountLabel) ??
				sanitizeDisplayText(resolveDisplayEmail(account.email, maskEmail)) ??
				`Account ${index + 1}`,
			active: index === pool?.activeIndex,
			enabled: account.enabled !== false,
			activeStartAt: subscriptionDates[index]?.activeStartAt ?? null,
			activeUntilAt: subscriptionDates[index]?.activeUntilAt ?? null,
			gracePeriodEndAt: subscriptionDates[index]?.gracePeriodEndAt ?? null,
			willRenew: subscriptionDates[index]?.willRenew ?? null,
			isDelinquent: subscriptionDates[index]?.isDelinquent ?? null,
			billingPeriod: subscriptionDates[index]?.billingPeriod ?? null,
			planType: subscriptionDates[index]?.planType ?? null,
		})),
		details: formatQuotaDetailsText(details, now, { quotaDisplay, maskEmail: getCodexTuiMaskEmailInQuotaDetails(config) }),
		showFor: status.showFor,
	};
}
