import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { adoptDesktopPoolChange } from "./activation.js";
import { AccountManager } from "./lib/accounts.js";
import { observeResetRecovery } from "./lib/accounts/reset-recovery.js";
import type { ToolContext } from "./lib/tool-context.js";
import { resolveDisplayEmail } from "./lib/account-display.js";
import { stripAutoDisableNote } from "./lib/accounts/state.js";
import {
	consumeCodexResetCredit, createRedeemRequestId, fetchCodexResetCredits, normalizeResetCreditCount, parseCodexResetCredits,
	type CodexResetConsumePayload, type CodexResetCreditsSummary,
} from "./lib/codex-reset.js";
import { createUsageAccountFingerprint, deduplicateUsageAccountIndices, fetchAccountSubscriptionDates, resolveCodexUsageAccountId, subscriptionAccountId } from "./lib/codex-usage.js";
import type { RefreshErrorCode } from "./lib/refresh-error.js";
import { getCodexTuiMaskEmail, getPerProjectAccounts, loadPluginConfig } from "./lib/config.js";
import { getPlanWeight } from "./lib/plan-allotment.js";
import { MODEL_FAMILIES } from "./lib/prompts/codex.js";
import { isKeychainOptInEnabled, readFromKeychain } from "./lib/storage/keychain.js";
import { withAccountStorageTransaction } from "./lib/storage/load-save.js";
import type { AccountMetadataV3, AccountStorageV3 } from "./lib/storage/migrations.js";
import { normalizeAccountStorage } from "./lib/storage/normalize.js";
import { createStorageScope, getCurrentProjectStorageKey, getStoragePath, setStoragePath } from "./lib/storage/state.js";
import { getSubscriptionCachePath, loadSubscriptionCache, readSubscriptionSnapshot, refreshSubscriptionSnapshot } from "./lib/subscription-cache.js";
import { invalidateTuiQuotaOverviewAccount, mergeTuiQuotaOverviewAccounts, readTuiQuotaOverviewSnapshot, TUI_QUOTA_OVERVIEW_CACHE_FILE, type TuiQuotaOverviewAccount, type TuiQuotaOverviewSnapshot } from "./lib/tui-quota-cache.js";
import { fetchReadOnlyOverviewAccount } from "./lib/tui-quota-overview.js";
import { sanitizeDisplayText } from "./lib/ui/display-text.js";
import { CodexQuotaRpc, type DesktopNativeLogin } from "./quota-rpc.js";
import { findDesktopNativeLogin, mayShareDesktopLogin } from "./lib/desktop-native-signout.js";

const REFRESH_INTERVAL_MS = 5 * 60_000;
const redeemingAccounts = new Set<string>();

type UsageEntry = { attemptedAt: number; pending?: Promise<void>; reading?: TuiQuotaOverviewAccount; failedAt?: number; error?: RefreshErrorCode };
type PoolUsage = { users: number; entries: Map<string, UsageEntry>; invalidations: Map<string, number>; skippedSubscriptionAt: Map<string, number> };
// Locations backed by the same pool coalesce. Never share observations across storage scopes.
const usageByPool = new Map<string, PoolUsage>();

function mergeCachedRows(usage: PoolUsage, snapshot: TuiQuotaOverviewSnapshot, members: Set<string>) {
	for (const row of snapshot.accounts) {
		if (!members.has(row.fingerprint)) continue;
		const entry: UsageEntry = usage.entries.get(row.fingerprint) ?? { attemptedAt: -Infinity };
		const fetchedAt = row.fetchedAt ?? snapshot.fetchedAt;
		if (fetchedAt >= (entry.reading?.fetchedAt ?? -Infinity)) entry.reading = { ...row, fetchedAt };
		if (row.invalidatedAt !== undefined) usage.invalidations.set(row.fingerprint,
			Math.max(usage.invalidations.get(row.fingerprint) ?? -Infinity, row.invalidatedAt));
		if (row.readFailedAt !== undefined && row.readFailedAt >= (entry.reading?.fetchedAt ?? -Infinity) && row.readFailedAt > (entry.failedAt ?? -Infinity)) {
			entry.failedAt = row.readFailedAt;
			entry.error = "unavailable"; // Older/shared snapshots carry no typed reason.
		} else if (entry.failedAt !== undefined && fetchedAt > entry.failedAt && row.readFailedAt === undefined) {
			entry.failedAt = undefined;
			entry.error = undefined;
		}
		usage.entries.set(row.fingerprint, entry);
	}
}

async function refreshUsageRow(cachePath: string, usage: PoolUsage, pool: AccountStorageV3, index: number, automatic: boolean): Promise<void> {
	const account = pool.accounts[index];
	if (!account) return;
	const fingerprint = createUsageAccountFingerprint(account);
	const existing = usage.entries.get(fingerprint);
	if (existing?.pending) return existing.pending;
	const now = Date.now();
	// Manual refresh bypasses freshness, never an in-flight read. Even a hidden
	// pre-reset reading or an unsuccessful attempt throttles automatic refreshes.
	const lastRead = Math.max(existing?.attemptedAt ?? -Infinity, existing?.reading?.fetchedAt ?? -Infinity,
		existing?.failedAt ?? -Infinity);
	if (automatic && now - lastRead < REFRESH_INTERVAL_MS) return;
	const entry: UsageEntry = existing ?? { attemptedAt: now };
	usage.entries.set(fingerprint, entry);
	entry.attemptedAt = now;
	const generation = usage.invalidations.get(fingerprint);
	entry.pending = fetchReadOnlyOverviewAccount(pool, index).then(async (result) => {
		if (generation !== usage.invalidations.get(fingerprint)) return;
		if (result && "reading" in result) {
			const fetchedAt = Math.max(now, (generation ?? -Infinity) + 1);
			const row = { ...result.reading, fetchedAt };
			const committed = await mergeTuiQuotaOverviewAccounts(cachePath, [row], fetchedAt).catch(() => undefined);
			if (committed) mergeCachedRows(usage, committed, new Set([fingerprint]));
			else if (generation === usage.invalidations.get(fingerprint) && fetchedAt >= (entry.reading?.fetchedAt ?? -Infinity)) entry.reading = row;
			if (fetchedAt >= (entry.failedAt ?? -Infinity)) {
				entry.failedAt = undefined;
				entry.error = undefined;
			}
		} else if (result && now >= (entry.failedAt ?? -Infinity)) {
			entry.failedAt = now;
			entry.error = result.reason;
		}
	}).finally(() => { entry.pending = undefined; });
	return entry.pending;
}

type RedeemOutcome = "redeemed" | "redeemedCleanupFailed" | "unavailable" | "failed" | "uncertain";

function resetCredentials(account: AccountMetadataV3) {
	const { accessToken, organizationId } = account;
	if (account.enabled === false || !accessToken?.trim() || (account.expiresAt ?? 0) <= Date.now() + 30_000) return undefined;
	const accountId = resolveCodexUsageAccountId({ account, accessToken });
	return accountId ? { accountId, accessToken, organizationId } : undefined;
}

function redeemableCredits(summary: CodexResetCreditsSummary) {
	if (!summary.availableCount) return [];
	const now = Date.now();
	return summary.credits.filter((credit) => credit.isAvailable).map((credit) => {
		const expiry = Date.parse(credit.expiresAt ?? "");
		return { id: credit.id, expiry: Number.isFinite(expiry) ? expiry : Infinity };
	}).filter(({ expiry }) => expiry > now).sort((a, b) => a.expiry - b.expiry);
}

function confirmedRedemption(result: CodexResetConsumePayload, creditId: string) {
	const credit = result?.credit;
	if (credit?.id !== undefined && credit.id !== creditId) return false;
	if (credit?.status !== undefined) return credit.status === "redeemed";
	return (typeof credit?.redeemed_at === "string" && Number.isFinite(Date.parse(credit.redeemed_at))) ||
		(typeof result?.windows_reset === "string" && !!result.windows_reset.trim()) ||
		(Array.isArray(result?.windows_reset) && result.windows_reset.some((window: unknown) => typeof window === "string" && !!window.trim()));
}

type CreditCountEntry = { count: number | null; nextAttemptAt: number; pending?: Promise<void> };

type FingerprintedAccount = { account: AccountMetadataV3; fingerprint: string };

// Unlike loadAccounts(), never seed a pool, replay a journal, or migrate a file.
async function readPool() {
	const parse = (text: string) => normalizeAccountStorage(JSON.parse(text.replace(/^\uFEFF/, "")) as unknown);
	if (isKeychainOptInEnabled()) {
		const blob = await readFromKeychain(getCurrentProjectStorageKey()).catch(() => null);
		if (blob !== null) {
			try {
				return parse(blob);
			} catch (error) {
				if (!(error instanceof SyntaxError)) throw new Error("Unsupported account pool format");
				// As in the primary plugin, invalid keychain JSON falls back to the file.
			}
		}
	}
	try {
		return parse(await readFile(getStoragePath(), "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		// JSON parse errors can include excerpts of the credential file.
		throw new Error("Cannot read the account pool");
	}
}

export type DesktopResetRuntime = Pick<ToolContext, "observeResetRecovery" | "onResetRedeemed">;

export async function setupDesktopQuota(context: Plugin.Context, tools?: DesktopResetRuntime) {
	const run = createStorageScope();
	run(() => setStoragePath(getPerProjectAccounts(loadPluginConfig()) ? context.location.directory : null));
	const stateDir = run(() => dirname(getStoragePath()));
	const cachePath = join(stateDir, TUI_QUOTA_OVERVIEW_CACHE_FILE);
	const subscriptionCachePath = getSubscriptionCachePath(stateDir);
	const usage: PoolUsage = usageByPool.get(cachePath) ?? { users: 0, entries: new Map(), invalidations: new Map(), skippedSubscriptionAt: new Map() };
	usageByPool.set(cachePath, usage);
	usage.users++;
	let released = false;
	const releaseUsage = () => {
		if (released) return;
		released = true;
		if (--usage.users === 0) usageByPool.delete(cachePath);
	};
	const resetSecret = randomBytes(32);
	const { invalidations, skippedSubscriptionAt } = usage;
	const uncertainCredits = new Map<string, string>();
	const creditCounts = new Map<string, CreditCountEntry>();
	function resetTarget(index: number, fingerprint: string) {
		return createHmac("sha256", resetSecret).update(`${index}:${fingerprint}:${invalidations.get(fingerprint) ?? ""}`).digest("hex");
	}
	function accountTarget(index: number, account: AccountMetadataV3) {
		// Distinct from a reset authorization. A new credential, shifted row or
		// changed enabled state must invalidate the displayed confirmation.
		return createHmac("sha256", resetSecret).update(JSON.stringify(["manage", index, account.accountId,
			account.accountUserId, account.organizationId, account.refreshToken, account.addedAt, account.enabled !== false])).digest("hex");
	}
	async function invalidateResetReading(index: number, fingerprint: string, count: number | null) {
		const now = Math.max(Date.now(), (invalidations.get(fingerprint) ?? -Infinity) + 1);
		invalidations.set(fingerprint, now);
		creditCounts.set(fingerprint, { count, nextAttemptAt: now });
		// Local invalidation still applies if persisting the cache fails after redemption.
		await invalidateTuiQuotaOverviewAccount(cachePath, fingerprint, now, index).catch(() => undefined);
	}
	async function refreshCreditCount(account: AccountMetadataV3, fingerprint: string, force: boolean): Promise<void> {
		const request = resetCredentials(account);
		if (!request) return;
		const cached = creditCounts.get(fingerprint);
		if (cached?.pending) return cached.pending;
		const now = Date.now();
		if (!force && cached && now < cached.nextAttemptAt) return;
		const entry: CreditCountEntry = { count: cached?.count ?? null, nextAttemptAt: now + REFRESH_INTERVAL_MS };
		entry.pending = fetchCodexResetCredits(request).then((payload) => {
			const summary = parseCodexResetCredits(payload);
			entry.count = Math.min(summary.availableCount, redeemableCredits(summary).length);
		}).catch(() => {
			// Listing is optional; never expose an upstream error or erase a known count.
		}).finally(() => { entry.pending = undefined; });
		creditCounts.set(fingerprint, entry);
		return entry.pending;
	}
	async function refreshSubscriptions(accounts: FingerprintedAccount[], retryFailure: boolean) {
		// Match quota polling's limit of two accounts per pass at a time.
		for (let offset = 0; offset < accounts.length; offset += 2) {
			await Promise.all(accounts.slice(offset, offset + 2).map(async ({ account, fingerprint }) => {
				if (account.enabled === false) return;
				const accessToken = account.accessToken;
				// A read-only Desktop caller with no usable token must not claim a refresh from V2.
				if (typeof accessToken !== "string" || !accessToken.trim() || (account.expiresAt ?? 0) <= Date.now() + 30_000 || !subscriptionAccountId(account, accessToken)) {
					if (readSubscriptionSnapshot(subscriptionCachePath, account).status !== "fresh") skippedSubscriptionAt.set(fingerprint, Date.now());
					return;
				}
				await refreshSubscriptionSnapshot(subscriptionCachePath, account,
					() => fetchAccountSubscriptionDates(account, accessToken), undefined, { retryFailure });
			}));
		}
	}
	const register = () => context.rpc.register(CodexQuotaRpc, {
		quota: (input) => run(async () => {
			const [pool, disk] = await Promise.all([
				readPool(), readTuiQuotaOverviewSnapshot(cachePath), loadSubscriptionCache(subscriptionCachePath),
			]);
			const poolAccounts = (pool?.accounts ?? []).map((account) => ({ account, fingerprint: createUsageAccountFingerprint(account) }));
			const selection = input.account;
			const selected = selection && poolAccounts[selection.index - 1];
			const refreshTargetStale = selection && (!selected || selection.target !== accountTarget(selection.index, selected.account));
			const members = new Set(poolAccounts.map(({ fingerprint }) => fingerprint));
			for (const fingerprint of skippedSubscriptionAt.keys()) if (!members.has(fingerprint)) skippedSubscriptionAt.delete(fingerprint);
			if (disk) mergeCachedRows(usage, disk, members);
			const visibleRow = (fingerprint: string) => {
				const row = usage.entries.get(fingerprint)?.reading;
				return row && (row.fetchedAt ?? -Infinity) > (invalidations.get(fingerprint) ?? -Infinity) ? row : undefined;
			};
			const refreshUsage = async () => {
				if (!pool) return;
				for (const [fingerprint, entry] of usage.entries) {
					if (!members.has(fingerprint) && !entry.pending && Date.now() - entry.attemptedAt >= REFRESH_INTERVAL_MS) usage.entries.delete(fingerprint);
				}
				const indices = selection ? [selection.index - 1] : deduplicateUsageAccountIndices(pool);
				for (let offset = 0; offset < indices.length; offset += 2) {
					await Promise.all(indices.slice(offset, offset + 2).map((index) => refreshUsageRow(cachePath, usage, pool, index, !!input.automatic)));
				}
			};
			// A shifted/replaced row must never turn a targeted read into a pool refresh.
			if (!refreshTargetStale && selected?.account.enabled !== false) {
				await Promise.all([
					input.refresh ? refreshUsage() : undefined,
					input.refresh || input.subscriptions ? refreshSubscriptions(selected ? [selected] : poolAccounts, input.refresh === true && !input.automatic) : undefined,
				]);
			}
			if (!selection && (input.refresh || input.subscriptions)) {
				// An applicable-now count takes the place of the banked count in
				// the overview. List credits to disambiguate it, and after a spend.
				const accounts = poolAccounts.filter(({ fingerprint }) => typeof visibleRow(fingerprint)?.resetCreditsApplicable === "number" || creditCounts.has(fingerprint));
				for (let offset = 0; offset < accounts.length; offset += 2) {
					await Promise.all(accounts.slice(offset, offset + 2).map(({ account, fingerprint }) =>
						refreshCreditCount(account, fingerprint, !!input.refresh && !input.automatic)));
				}
			}
			const now = Date.now();
			let stale = false;
			const maskEmail = getCodexTuiMaskEmail(loadPluginConfig());
			const accounts = poolAccounts.map(({ account, fingerprint }, index) => {
				const displayName = sanitizeDisplayText(account.accountLabel?.trim()) ?? sanitizeDisplayText(resolveDisplayEmail(account.email, maskEmail));
				const row = visibleRow(fingerprint);
				const polledAt = row?.fetchedAt;
				const failedAt = usage.entries.get(fingerprint)?.failedAt;
				const updatedAt = polledAt ?? null;
				const planType = row?.planType?.trim() || null;
				let observed = false;
				const window = (minutes: number) => {
					const limit = row?.limits.find((item) => item.windowMinutes === minutes);
					const resetAt = limit?.resetAtMs ?? null;
					const expired = resetAt !== null && resetAt <= now;
					if (limit) {
						observed = true;
						if (expired || polledAt === undefined || now - polledAt >= REFRESH_INTERVAL_MS ||
							row?.readFailedAt !== undefined || (failedAt !== undefined && failedAt >= polledAt)) stale = true;
					}
					return { remainingPercent: expired ? null : limit?.leftPercent ?? null, resetAt };
				};
				const fiveHour = window(300);
				const weekly = window(10080);
				// Free accounts can be fresh without either of the displayed windows.
				if (!observed && planType?.toLowerCase() === "free") window(43200);
				if (!observed) stale = true;
				const subscription = readSubscriptionSnapshot(subscriptionCachePath, account, now);
				const { dates } = subscription;
				const skippedAt = skippedSubscriptionAt.get(fingerprint);
				if (skippedAt !== undefined && (subscription.resultAt ?? subscription.observedAt ?? -Infinity) >= skippedAt) skippedSubscriptionAt.delete(fingerprint);
				const subscriptionError = skippedSubscriptionAt.has(fingerprint) ? "credentials" as const : subscription.error;
				const quotaError = usage.entries.get(fingerprint)?.error;
				const knownCount = creditCounts.get(fingerprint)?.count ??
					(invalidations.has(fingerprint) ? null : normalizeResetCreditCount(row?.resetCredits));
				return { index: index + 1, active: index === pool?.activeIndex, enabled: account.enabled !== false,
					...(displayName ? { displayName } : {}),
					...(account.enabled !== false && (quotaError || subscriptionError) ? { refreshErrors: {
						...(quotaError ? { quota: quotaError } : {}), ...(subscriptionError ? { subscription: subscriptionError } : {}),
					} } : {}),
					accountTarget: accountTarget(index + 1, account),
					isDelinquent: dates?.isDelinquent ?? null, subscriptionEndAt: dates?.activeUntilAt ?? null,
					gracePeriodEndAt: dates?.gracePeriodEndAt ?? null,
					planType, planWeight: getPlanWeight(planType ?? account.planType),
					resetCredits: Number.isSafeInteger(knownCount) ? knownCount : null,
					resetTarget: resetCredentials(account) ? resetTarget(index + 1, fingerprint) : null,
					fiveHour, weekly, updatedAt };
			});
			return { accounts, stale, ...(refreshTargetStale ? { refreshTargetStale: true as const } : {}) };
		}),
		updateAccount: (input) => run(async (): Promise<{ outcome: "updated" | "stale" | "failed"; native?: DesktopNativeLogin }> => {
			const { index, target, action } = input;
			if ((action === "remove" && input.confirm !== true) || !Number.isSafeInteger(index) || index < 1 || !["remove", "enable", "disable"].includes(action)) {
				return { outcome: "failed" };
			}
			try {
				let native: DesktopNativeLogin | undefined;
				if (action === "remove") {
					const selected = (await readPool())?.accounts[index - 1];
					if (!selected || target !== accountTarget(index, selected)) return { outcome: "stale" };
					// Host resolution can refresh credentials. Do it outside the pool lock,
					// then recheck the confirmed selection under the lock before removing.
					native = await findDesktopNativeLogin(context.integration, selected, context.location.directory);
				}
				// Resolve runtime locations without the transaction's path pin, but
				// retire their old managers before the next writer acquires the lease.
				const adopt = AsyncLocalStorage.bind(adoptDesktopPoolChange);
				const updated = await withAccountStorageTransaction(async (pool, persist) => {
					const slot = index - 1;
					const account = pool?.accounts[slot];
					if (!pool || !account || target !== accountTarget(index, account)) return false;
					if (action !== "remove" && (action === "disable") === (account.enabled === false)) {
						if (action === "enable") AccountManager.applyManualEnable(account);
						return false;
					}
					const cleared = action === "enable" && account.cooldownReason === "auth-failure" ? [{ ...account }] : undefined;
					if (action === "remove") {
						if (native?.status === "matched" && pool.accounts.some((row, i) => i !== slot && mayShareDesktopLogin(account, row))) {
							native = { status: "ambiguous" };
						}
						pool.accounts.splice(slot, 1);
					}
					else if (action === "disable") account.enabled = false;
					else {
						delete account.enabled;
						account.accountNote = stripAutoDisableNote(account.accountNote);
						if (cleared) {
							delete account.cooldownReason;
							delete account.coolingDownUntil;
						}
					}
					const firstEnabled = Math.max(0, pool.accounts.findIndex((row) => row.enabled !== false));
					const remap = (selected: number) => {
						const next = action === "remove" && selected > slot ? selected - 1 : selected;
						return pool.accounts[next] && pool.accounts[next].enabled !== false ? next : firstEnabled;
					};
					pool.activeIndex = remap(pool.activeIndex);
					if (pool.activeIndexByFamily) {
						for (const family of MODEL_FAMILIES) {
							const selected = pool.activeIndexByFamily[family];
							if (selected !== undefined) pool.activeIndexByFamily[family] = remap(selected);
						}
					}
					await persist(pool);
					if (action === "enable") AccountManager.applyManualEnable(account, cleared?.[0]?.coolingDownUntil);
					adopt(getStoragePath(), pool, cleared);
					return true;
				});
				return updated ? { outcome: "updated", ...(native && { native }) } : { outcome: "stale" };
			} catch {
				return { outcome: "failed" };
			}
		}),
		redeemResetCredit: ({ index, target, confirm }) => run(async (): Promise<{ outcome: RedeemOutcome }> => {
			if (confirm !== true || !Number.isSafeInteger(index) || index < 1) return { outcome: "unavailable" };
			try {
				const readTarget = async () => {
					const account = (await readPool())?.accounts[index - 1];
					if (!account) return undefined;
					const fingerprint = createUsageAccountFingerprint(account);
					if (target !== resetTarget(index, fingerprint)) return undefined;
					const request = resetCredentials(account);
					return request ? { fingerprint, request, account } : undefined;
				};
				const selected = await readTarget();
				if (!selected) return { outcome: "unavailable" };
				const { fingerprint, request } = selected;
				const key = JSON.stringify([request.accountId, request.organizationId]);
				if (redeemingAccounts.has(key)) return { outcome: "unavailable" };
				redeemingAccounts.add(key);
				try {
					const summary = parseCodexResetCredits(await fetchCodexResetCredits(request));
					// Membership and credentials can change while awaiting the list.
					const current = await readTarget();
					if (!current || current.request.accountId !== request.accountId || current.request.accessToken !== request.accessToken) {
						return { outcome: "unavailable" };
					}
					const available = redeemableCredits(summary);
					const count = Math.min(summary.availableCount, available.length);
					creditCounts.set(fingerprint, { count, nextAttemptAt: Date.now() + REFRESH_INTERVAL_MS });
					const uncertainId = uncertainCredits.get(fingerprint);
					const credit = uncertainId ? available.find(({ id }) => id === uncertainId) : available[0];
					if (!credit) {
						uncertainCredits.delete(fingerprint);
						return { outcome: "unavailable" };
					}
					const recover = tools?.observeResetRecovery?.(current.account) ?? observeResetRecovery(current.account);
					try {
						const result = await consumeCodexResetCredit({ ...current.request, creditId: credit.id,
							redeemRequestId: createRedeemRequestId(credit.id) });
						if (confirmedRedemption(result, credit.id)) {
							uncertainCredits.delete(fingerprint);
							await invalidateResetReading(index, fingerprint, count - 1);
							try {
								await recover();
								tools?.onResetRedeemed?.();
							} catch {
								return { outcome: "redeemedCleanupFailed" };
							}
							return { outcome: "redeemed" };
						}
					} catch {
						// The POST may have reached the backend. Never expose upstream text.
					}
					uncertainCredits.set(fingerprint, credit.id);
					await invalidateResetReading(index, fingerprint, null);
					return { outcome: "uncertain" };
				} finally {
					redeemingAccounts.delete(key);
				}
			} catch {
				return { outcome: "failed" };
			}
		}),
	});
	try {
		const registration = await register();
		return () => { releaseUsage(); return registration.dispose(); };
	} catch (error) {
		releaseUsage();
		throw error;
	}
}
