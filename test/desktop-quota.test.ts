import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setupDesktopQuota, type DesktopResetRuntime } from "../packages/core/desktop-quota.js";
import { AccountManager } from "../packages/core/lib/accounts.js";
import { observeResetRecovery } from "../packages/core/lib/accounts/reset-recovery.js";
import { AUTH_FAILURE_DISABLE_NOTE_MARKER } from "../packages/core/lib/accounts/state.js";
import { createRedeemRequestId } from "../packages/core/lib/codex-reset.js";
import { createUsageAccountFingerprint } from "../packages/core/lib/codex-usage.js";
import type { AccountMetadataV3, AccountStorageV3 } from "../packages/core/lib/storage/migrations.js";
import { createStorageScope, getStoragePath, setStoragePath } from "../packages/core/lib/storage/state.js";
import * as subscriptionCache from "../packages/core/lib/subscription-cache.js";
import { TUI_QUOTA_OVERVIEW_CACHE_FILE, type TuiQuotaOverviewAccount } from "../packages/core/lib/tui-quota-cache.js";

type RefreshReason = "credentials" | "timeout" | "network" | "unavailable";
type OverviewResult = { reading: TuiQuotaOverviewAccount } | { error: string; credential: boolean; reason: RefreshReason } | undefined;
const { fetchOverview } = vi.hoisted(() => ({
	fetchOverview: vi.fn<(storage: AccountStorageV3, index: number) => Promise<OverviewResult>>(),
}));
vi.mock("../packages/core/lib/tui-quota-overview.js", () => ({ fetchReadOnlyOverviewAccount: fetchOverview }));

const now = 1_800_000_000_000;
const interval = 5 * 60_000;
const subscriptionInterval = 30 * 60_000;
const manual = { refresh: true };
const automatic = { refresh: true, automatic: true };
const endAt = now + 60_000;
const graceAt = endAt + 60_000;
const account = { accountId: "FAKE_ACCOUNT", accessToken: "FAKE_ACCESS", refreshToken: "FAKE_REFRESH", expiresAt: now + 3_600_000, addedAt: now, lastUsed: now };
const otherAccount = { ...account, accountId: "FAKE_OTHER", refreshToken: "FAKE_OTHER_REFRESH" };
const unknown = { isDelinquent: null, subscriptionEndAt: null, gracePeriodEndAt: null };
const fetchSubscription = vi.fn<typeof fetch>();

type AccountSelection = { index: number; target: string };
type UpdateAccountInput = AccountSelection & (
	{ action: "remove"; confirm: true } | { action: "disable" | "enable" }
);

function overviewRow(account: AccountMetadataV3, index: number, leftPercent = 50): TuiQuotaOverviewAccount {
	return {
		fingerprint: createUsageAccountFingerprint(account), index: index + 1,
		limits: [{ label: "5h", windowMinutes: 300, usedPercent: 100 - leftPercent, leftPercent, resetAtMs: now + 3_600_000 }],
	};
}

async function writeOverview(poolPath: string, fetchedAt: number, accounts: TuiQuotaOverviewAccount[]) {
	await writeFile(join(dirname(poolPath), TUI_QUOTA_OVERVIEW_CACHE_FILE), JSON.stringify({ version: 1, fetchedAt, accounts }));
}

function fetchedIndices() {
	return fetchOverview.mock.calls.map(([, index]) => index);
}

async function connect(directory: string, runtime?: DesktopResetRuntime) {
	type Quota = (input: { refresh?: boolean; automatic?: boolean; subscriptions?: boolean; account?: AccountSelection }) =>
		Promise<{ stale: boolean; refreshTargetStale?: boolean; accounts: Array<{
			index: number; accountTarget: string | null; resetTarget: string | null; resetCredits: number | null; planType: string | null;
			refreshErrors?: { quota?: RefreshReason; subscription?: RefreshReason };
		}> }>;
	type Redeem = (input: { index: number; target: string; confirm: true }) => Promise<{ outcome: string }>;
	type UpdateAccount = (input: UpdateAccountInput) => Promise<{ outcome: "updated" | "stale" | "failed" }>;
	const register = vi.fn(async (_rpc: unknown, _handlers: { quota: Quota; redeemResetCredit: Redeem; updateAccount: UpdateAccount }) => ({ dispose: vi.fn() }));
	await setupDesktopQuota({ location: { directory }, rpc: { register } } as unknown as Plugin.Context, runtime);
	const handlers = register.mock.calls[0]?.[1];
	if (!handlers) throw new Error("Desktop quota RPC was not registered");
	return handlers;
}

async function fixture(
	accounts: AccountMetadataV3[] = [account],
	overviewFields: Partial<Pick<TuiQuotaOverviewAccount, "resetCredits" | "resetCreditsApplicable" | "planType" | "limits">> = {},
	selection: Pick<AccountStorageV3, "activeIndex" | "activeIndexByFamily"> = { activeIndex: 0 },
) {
	const directory = await mkdtemp(join(homedir(), "desktop-quota-test-"));
	await writeFile(join(directory, "package.json"), "{}");
	const poolPath = createStorageScope()(() => { setStoragePath(directory); return getStoragePath(); });
	await mkdir(dirname(poolPath), { recursive: true });
	const contents = JSON.stringify({ version: 3, accounts, ...selection });
	await writeFile(poolPath, contents);
	await writeOverview(poolPath, now, accounts.map((account, index) => ({ ...overviewRow(account, index), ...overviewFields })));
	return { ...await connect(directory), contents, directory, poolPath };
}

beforeEach(() => {
	vi.stubEnv("CODEX_AUTH_PER_PROJECT_ACCOUNTS", "1");
	vi.stubGlobal("fetch", fetchSubscription.mockReset().mockImplementation(async () => new Response(null, { status: 503 })));
	vi.spyOn(Date, "now").mockReturnValue(now);
	fetchOverview.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

it("prefers account labels, honors email masking, and omits missing display names", async () => {
	const { quota } = await fixture([
		{ ...account, accountLabel: "Work", email: "work@example.org" },
		{ ...otherAccount, email: "personal@example.org" },
		{ ...account, accountId: "FAKE_THIRD", refreshToken: "FAKE_THIRD_REFRESH" },
	]);
	vi.stubEnv("CODEX_TUI_MASK_EMAIL", "1");
	const { accounts } = await quota({});
	expect(accounts[0]).toMatchObject({ displayName: "Work", active: true });
	expect(accounts[1]).toMatchObject({ displayName: "pe***@example.org" });
	expect(accounts[2]).not.toHaveProperty("displayName");
	vi.stubEnv("CODEX_TUI_MASK_EMAIL", "0");
	expect((await quota({})).accounts[1]).toMatchObject({ displayName: "personal@example.org" });
});

it("loads subscriptions without polling fresh quota or writing credentials, then shares the cache across registrations", async () => {
	const { quota, contents, directory, poolPath } = await fixture();
	expect(await quota({})).toMatchObject({ stale: false, accounts: [unknown] });
	expect(fetchSubscription).not.toHaveBeenCalled();
	fetchSubscription.mockResolvedValueOnce(Response.json({ active_until: endAt, grace_period_end_timestamp: graceAt, is_delinquent: false }));
	const billing = { isDelinquent: false, subscriptionEndAt: endAt, gracePeriodEndAt: graceAt };
	expect(await quota({ ...automatic, subscriptions: true })).toMatchObject({ stale: false, accounts: [billing] });
	expect(fetchOverview).not.toHaveBeenCalled();
	expect(await quota({})).toMatchObject({ accounts: [billing] });
	const { quota: anotherInstance } = await connect(directory);
	expect(await anotherInstance({})).toMatchObject({ accounts: [billing] });
	vi.mocked(Date.now).mockReturnValue(now + 1);
	fetchOverview.mockResolvedValueOnce({ reading: overviewRow(account, 0, 75) });
	expect(await quota(manual)).toMatchObject({ stale: false, accounts: [{ ...billing, fiveHour: { remainingPercent: 75 } }] });
	expect(fetchedIndices()).toEqual([0]);
	expect(fetchSubscription).toHaveBeenCalledTimes(1);
	expect(await readFile(poolPath, "utf8")).toBe(contents);
});

it("joins a pending automatic refresh across registrations, then lets manual bypass the automatic throttle", async () => {
	const { quota, directory } = await fixture();
	const { quota: otherQuota } = await connect(directory);
	const attemptAt = now + interval;
	vi.mocked(Date.now).mockReturnValue(attemptAt);
	fetchSubscription.mockImplementation(async () => Response.json({ active_until: null }));
	await quota({ subscriptions: true });
	fetchSubscription.mockClear();
	const refreshSubscription = vi.spyOn(subscriptionCache, "refreshSubscriptionSnapshot");
	const pending = Promise.withResolvers<OverviewResult>();
	fetchOverview.mockReturnValueOnce(pending.promise);
	const first = quota(automatic);
	await vi.waitFor(() => expect(fetchedIndices()).toEqual([0]));
	const second = otherQuota(manual);
	try {
		// Both registrations enter their billing pass only after starting or joining quota refresh.
		await vi.waitFor(() => expect(refreshSubscription).toHaveBeenCalledTimes(2));
		expect(fetchedIndices()).toEqual([0]);
	} finally {
		pending.resolve({ reading: overviewRow(account, 0, 75) });
	}
	for (const result of await Promise.all([first, second])) {
		expect(result).toMatchObject({ stale: false, accounts: [{ updatedAt: attemptAt, fiveHour: { remainingPercent: 75 } }] });
	}
	expect(fetchSubscription).not.toHaveBeenCalled();
	const manualAt = attemptAt + interval - 1;
	vi.mocked(Date.now).mockReturnValue(manualAt);
	await otherQuota(automatic);
	expect(fetchedIndices()).toEqual([0]);
	fetchOverview.mockResolvedValueOnce({ reading: overviewRow(account, 0, 80) });
	expect(await otherQuota({ refresh: true, automatic: false })).toMatchObject({ stale: false, accounts: [
		{ updatedAt: manualAt, fiveHour: { remainingPercent: 80 } },
	] });
	vi.mocked(Date.now).mockReturnValue(manualAt + interval - 1);
	await quota(automatic);
	expect(fetchedIndices()).toEqual([0, 0]);
	vi.mocked(Date.now).mockReturnValue(manualAt + interval);
	fetchOverview.mockResolvedValueOnce({ reading: overviewRow(account, 0, 85) });
	expect(await quota(automatic)).toMatchObject({ stale: false, accounts: [{ fiveHour: { remainingPercent: 85 } }] });
	expect(fetchedIndices()).toEqual([0, 0, 0]);
});

it("bypasses throttles after both queries fail and joins overlapping manual retries", async () => {
	const { quota, directory } = await fixture();
	const { quota: otherQuota } = await connect(directory);
	fetchOverview.mockResolvedValueOnce({ error: "FAKE quota timeout", credential: false, reason: "timeout" });
	fetchSubscription.mockRejectedValueOnce(new Error("FAKE subscription network error"));
	const { accounts } = await quota(manual);
	expect(accounts[0]?.refreshErrors).toEqual({ quota: "timeout", subscription: "network" });

	vi.mocked(Date.now).mockReturnValue(now + 1);
	const throttled = await otherQuota(automatic);
	const target = throttled.accounts[0]?.accountTarget;
	if (!target) throw new Error("Expected a refresh target");
	expect(fetchedIndices()).toEqual([0]);
	expect(fetchSubscription).toHaveBeenCalledTimes(1);

	const usage = Promise.withResolvers<OverviewResult>();
	const subscription = Promise.withResolvers<Response>();
	fetchOverview.mockReturnValueOnce(usage.promise);
	fetchSubscription.mockReturnValueOnce(subscription.promise);
	const refreshSubscription = vi.spyOn(subscriptionCache, "refreshSubscriptionSnapshot");
	const first = quota(manual);
	const second = otherQuota({ ...manual, account: { index: 1, target } });
	try {
		await vi.waitFor(() => {
			expect(refreshSubscription).toHaveBeenCalledTimes(2);
			expect(fetchSubscription).toHaveBeenCalledTimes(2);
		});
		expect(fetchedIndices()).toEqual([0, 0]);
	} finally {
		usage.resolve({ reading: overviewRow(account, 0, 75) });
		subscription.resolve(Response.json({ active_until: endAt }));
	}
	for (const result of await Promise.all([first, second])) {
		expect(result.accounts[0]).toMatchObject({ fiveHour: { remainingPercent: 75 }, subscriptionEndAt: endAt });
		expect(result.accounts[0]).not.toHaveProperty("refreshErrors");
	}
	expect(fetchedIndices()).toEqual([0, 0]);
	expect(fetchSubscription).toHaveBeenCalledTimes(2);
});

it("uses individual disk ages and updates only the polled account in the shared cache", async () => {
	const { quota, directory, poolPath } = await fixture([account, otherAccount]);
	const freshAt = now - interval + 1;
	await writeOverview(poolPath, freshAt, [
		overviewRow(account, 0, 60),
		{ ...overviewRow(otherAccount, 1), fetchedAt: now - interval },
	]);
	const cachePath = join(dirname(poolPath), TUI_QUOTA_OVERVIEW_CACHE_FILE);
	fetchOverview.mockResolvedValueOnce({ reading: overviewRow(otherAccount, 1, 70) });
	expect(await quota(automatic)).toMatchObject({ stale: false, accounts: [
		{ updatedAt: freshAt, fiveHour: { remainingPercent: 60 } },
		{ updatedAt: now, fiveHour: { remainingPercent: 70 } },
	] });
	expect(fetchedIndices()).toEqual([1]);
	expect(JSON.parse(await readFile(cachePath, "utf8")) as unknown).toMatchObject({ accounts: [
		{ fingerprint: createUsageAccountFingerprint(account), limits: [{ leftPercent: 60 }] },
		{ fingerprint: createUsageAccountFingerprint(otherAccount), fetchedAt: now, limits: [{ leftPercent: 70 }] },
	] });

	vi.mocked(Date.now).mockReturnValue(now + 1);
	await writeOverview(poolPath, now + 1, [
		overviewRow(account, 0, 65),
		{ ...overviewRow(otherAccount, 1, 55), fetchedAt: now - 1 },
	]);
	const { quota: otherQuota } = await connect(directory);
	expect(await otherQuota(automatic)).toMatchObject({ stale: false, accounts: [
		{ updatedAt: now + 1, fiveHour: { remainingPercent: 65 } },
		{ updatedAt: now, fiveHour: { remainingPercent: 70 } },
	] });
	expect(fetchedIndices()).toEqual([1]);
});

it("fetches a newly added account without repolling an account inside its throttle window", async () => {
	const { quota, poolPath } = await fixture();
	vi.mocked(Date.now).mockReturnValue(now + interval);
	fetchOverview.mockResolvedValueOnce({ reading: overviewRow(account, 0, 60) });
	await quota(manual);
	const contents = JSON.stringify({ version: 3, accounts: [account, otherAccount], activeIndex: 0 });
	await writeFile(poolPath, contents);
	fetchOverview.mockResolvedValueOnce({ reading: overviewRow(otherAccount, 1, 65) });
	expect(await quota(automatic)).toMatchObject({ stale: false, accounts: [
		{ fiveHour: { remainingPercent: 60 } }, { fiveHour: { remainingPercent: 65 } },
	] });
	expect(fetchedIndices()).toEqual([0, 1]);
	expect(await readFile(poolPath, "utf8")).toBe(contents);
});

it.each([
	{ source: "manual", input: manual, diskAge: 0 },
	{ source: "automatic", input: automatic, diskAge: interval },
])("retains failed readings and throttles automatic retries after a $source refresh", async ({ input, diskAge }) => {
	const { quota, poolPath } = await fixture([account, otherAccount]);
	const diskAt = now - diskAge;
	await writeOverview(poolPath, diskAt, [overviewRow(account, 0)]);
	fetchSubscription.mockImplementation(async () => Response.json({ active_until: now + 3 * interval }));
	await quota({ subscriptions: true });
	const attemptAt = now + 1;
	vi.mocked(Date.now).mockReturnValue(attemptAt);
	const rawQuotaError = "FAKE_PRIVATE_QUOTA_ERROR";
	fetchOverview.mockImplementation(async (_storage, index) => index === 0 ? {
		error: rawQuotaError, credential: false, reason: "timeout",
	} : undefined);
	const stale = { stale: true, accounts: [
		{ updatedAt: diskAt, fiveHour: { remainingPercent: 50 } },
		{ updatedAt: null, fiveHour: { remainingPercent: null } },
	] };
	const failed = await quota(input);
	expect(failed).toMatchObject(stale);
	expect(failed.accounts[0]?.refreshErrors).toEqual({ quota: "timeout" });
	expect(failed.accounts[1]).not.toHaveProperty("refreshErrors");
	expect(JSON.stringify(failed)).not.toContain(rawQuotaError);
	vi.mocked(Date.now).mockReturnValue(attemptAt + interval - 1);
	const throttled = await quota(automatic);
	expect(throttled).toMatchObject(stale);
	expect(throttled.accounts[0]?.refreshErrors).toEqual({ quota: "timeout" });
	expect(fetchedIndices()).toEqual([0, 1]);
	vi.mocked(Date.now).mockReturnValue(attemptAt + interval);
	fetchOverview.mockImplementation(async (storage, index) => {
		const account = storage.accounts[index];
		return account ? { reading: overviewRow(account, index, 85) } : undefined;
	});
	const recovered = await quota(automatic);
	expect(recovered).toMatchObject({ stale: false, accounts: [
		{ updatedAt: attemptAt + interval, fiveHour: { remainingPercent: 85 } },
		{ updatedAt: attemptAt + interval, fiveHour: { remainingPercent: 85 } },
	] });
	expect(recovered.accounts[0]).not.toHaveProperty("refreshErrors");
	expect(fetchedIndices()).toEqual([0, 1, 0, 1]);
});

it("attributes independent quota and subscription failures to the affected rows and clears each on its own success", async () => {
	const { quota } = await fixture([account, otherAccount, {
		...account, accountId: "FAKE_DISABLED", refreshToken: "FAKE_DISABLED_REFRESH", enabled: false,
	}]);
	const initial = await quota({});
	for (const row of initial.accounts) expect(row).not.toHaveProperty("refreshErrors");
	fetchSubscription.mockImplementation(async () => Response.json({ active_until: endAt }));
	await quota({ subscriptions: true });

	vi.mocked(Date.now).mockReturnValue(endAt);
	const rawSubscriptionError = "FAKE_PRIVATE_SUBSCRIPTION_ERROR";
	fetchSubscription.mockClear().mockImplementation(async (url) => {
		const accountId = new URL(String(url)).searchParams.get("account_id");
		if (accountId === otherAccount.accountId) throw new Error(rawSubscriptionError);
		return Response.json({ active_until: graceAt });
	});
	fetchOverview.mockImplementation(async (_storage, index) => index === 0 ? {
		error: "FAKE_PRIVATE_CREDENTIAL_ERROR", credential: true, reason: "credentials",
	} : { reading: overviewRow(otherAccount, index, 75) });
	const failed = await quota(manual);
	expect(failed.accounts).toMatchObject([
		{ index: 1, subscriptionEndAt: graceAt, fiveHour: { remainingPercent: 50 } },
		{ index: 2, subscriptionEndAt: endAt, fiveHour: { remainingPercent: 75 } },
		{ index: 3, enabled: false },
	]);
	expect(failed.accounts.map((row) => row.refreshErrors)).toEqual([
		{ quota: "credentials" }, { subscription: "network" }, undefined,
	]);
	expect(JSON.stringify(failed)).not.toContain(rawSubscriptionError);
	expect(fetchedIndices()).toEqual([0, 1]);
	expect(fetchSubscription).toHaveBeenCalledTimes(2);

	vi.mocked(Date.now).mockReturnValue(endAt + 1);
	await quota({ subscriptions: true, automatic: true });
	expect(fetchSubscription).toHaveBeenCalledTimes(2);
	fetchSubscription.mockImplementation(async () => Response.json({ active_until: endAt + 2 * subscriptionInterval }));
	fetchOverview.mockImplementation(async (_storage, index) => index === 0 ? { reading: overviewRow(account, 0, 80) } : {
		error: "FAKE_PRIVATE_OVERVIEW_ERROR", credential: false, reason: "unavailable",
	});
	const quotaRecovered = await quota(manual);
	expect(quotaRecovered.accounts[0]).toMatchObject({ fiveHour: { remainingPercent: 80 } });
	expect(quotaRecovered.accounts.map((row) => row.refreshErrors)).toEqual([
		undefined, { quota: "unavailable" }, undefined,
	]);
	expect(quotaRecovered.accounts[1]).toMatchObject({
		subscriptionEndAt: endAt + 2 * subscriptionInterval, fiveHour: { remainingPercent: 75 },
	});
	expect(fetchSubscription).toHaveBeenCalledTimes(3);
	expect(new URL(String(fetchSubscription.mock.lastCall?.[0])).searchParams.get("account_id")).toBe(otherAccount.accountId);
	fetchOverview.mockImplementation(async (storage, index) => {
		const member = storage.accounts[index];
		return member ? { reading: overviewRow(member, index, 90) } : undefined;
	});
	const recovered = await quota(manual);
	for (const row of recovered.accounts) expect(row).not.toHaveProperty("refreshErrors");
	expect(fetchSubscription).toHaveBeenCalledTimes(3);
});

it("rechecks once at each subscription boundary, coalesces callers, and throttles failed attempts", async () => {
	const { quota } = await fixture();
	const automaticSubscriptions = { subscriptions: true, automatic: true };
	fetchSubscription.mockResolvedValueOnce(Response.json({ active_until: endAt, grace_period_end_timestamp: graceAt, is_delinquent: true }));
	await quota(automaticSubscriptions);
	vi.mocked(Date.now).mockReturnValue(endAt - 1);
	await quota(automaticSubscriptions);
	expect(fetchSubscription).toHaveBeenCalledTimes(1);

	vi.mocked(Date.now).mockReturnValue(endAt);
	const deferred = Promise.withResolvers<Response>();
	fetchSubscription.mockReturnValueOnce(deferred.promise);
	const first = quota(automaticSubscriptions);
	const second = quota({ subscriptions: true });
	await vi.waitFor(() => expect(fetchSubscription).toHaveBeenCalledTimes(2));
	deferred.resolve(new Response(null, { status: 503 }));
	for (const result of await Promise.all([first, second])) {
		expect(result.accounts).toMatchObject([{ isDelinquent: true, subscriptionEndAt: endAt, refreshErrors: { subscription: "unavailable" } }]);
	}
	await quota(automaticSubscriptions);
	await quota(automatic);
	expect(fetchSubscription).toHaveBeenCalledTimes(2);

	vi.mocked(Date.now).mockReturnValue(graceAt - 1);
	await quota(automaticSubscriptions);
	expect(fetchSubscription).toHaveBeenCalledTimes(2);
	vi.mocked(Date.now).mockReturnValue(graceAt);
	expect(await quota(automaticSubscriptions)).toMatchObject({ accounts: [{ gracePeriodEndAt: graceAt }] });
	await quota(automaticSubscriptions);
	expect(fetchSubscription).toHaveBeenCalledTimes(3);

	vi.mocked(Date.now).mockReturnValue(graceAt + subscriptionInterval - 1);
	await quota(automaticSubscriptions);
	expect(fetchSubscription).toHaveBeenCalledTimes(3);
	vi.mocked(Date.now).mockReturnValue(graceAt + subscriptionInterval);
	fetchSubscription.mockResolvedValueOnce(Response.json({ active_until: null }));
	const noDates = await quota(automaticSubscriptions);
	expect(noDates).toMatchObject({ accounts: [
		{ isDelinquent: true, subscriptionEndAt: endAt, gracePeriodEndAt: graceAt },
	] });
	expect(noDates.accounts[0]).not.toHaveProperty("refreshErrors");
	await quota(automaticSubscriptions);
	expect(fetchSubscription).toHaveBeenCalledTimes(4);
});

it("retains dates after token rotation for the same seat without reusing them for a different seat or account", async () => {
	const seat = { ...account, organizationId: "FAKE_ORG", accountUserId: "FAKE_USER" };
	const { quota, poolPath } = await fixture([seat]);
	fetchSubscription.mockResolvedValueOnce(Response.json({ active_until: endAt }));
	await quota({ refresh: true });
	const otherSeat = { ...seat, accountUserId: "FAKE_OTHER_USER", refreshToken: "FAKE_OTHER_SEAT_REFRESH", expiresAt: now + 30_000 };
	const missingAccess = { accountId: "FAKE_SECOND_ACCOUNT", refreshToken: "FAKE_MISSING_ACCESS", addedAt: now, lastUsed: now };
	const rotated = { ...seat, accessToken: undefined, refreshToken: "FAKE_ROTATED_REFRESH" };
	const accounts = [
		rotated,
		otherSeat,
		missingAccess,
	];
	await writeFile(poolPath, JSON.stringify({ version: 3, accounts, activeIndex: 0 }));
	const refresh = await quota({ subscriptions: true });
	expect(refresh).toMatchObject({ accounts: [{ subscriptionEndAt: endAt }, unknown, unknown] });
	expect(refresh.accounts[0]).not.toHaveProperty("refreshErrors");
	expect(refresh.accounts.slice(1).map((row) => row.refreshErrors)).toEqual([
		{ subscription: "credentials" }, { subscription: "credentials" },
	]);
	expect(fetchSubscription).toHaveBeenCalledTimes(1);

	const cachePath = subscriptionCache.getSubscriptionCachePath(dirname(poolPath));
	const renewal = { activeStartAt: null, activeUntilAt: endAt + 60_000, gracePeriodEndAt: null,
		willRenew: null, isDelinquent: null, billingPeriod: null, planType: null };
	// A credential-capable caller can still claim both refreshes at the same instant.
	for (const member of [otherSeat, missingAccess]) {
		expect(await subscriptionCache.refreshSubscriptionSnapshot(cachePath, member, async () => renewal)).toMatchObject({ dates: renewal });
	}
	vi.mocked(Date.now).mockReturnValue(endAt);
	const expired = await quota({ subscriptions: true });
	expect(expired.accounts[0]).toMatchObject({ subscriptionEndAt: endAt, refreshErrors: { subscription: "credentials" } });
	for (const row of expired.accounts.slice(1)) expect(row).not.toHaveProperty("refreshErrors");
	expect(fetchSubscription).toHaveBeenCalledTimes(1);
	expect(await subscriptionCache.refreshSubscriptionSnapshot(cachePath, rotated, async () => renewal)).toMatchObject({ dates: renewal });
	const renewed = await quota({ subscriptions: true });
	expect(renewed.accounts[0]).toMatchObject({ subscriptionEndAt: renewal.activeUntilAt });
	expect(renewed.accounts[0]).not.toHaveProperty("refreshErrors");
});

const available = (id: string, expiresAt?: number) => ({
	id, status: "available", expires_at: expiresAt === undefined ? undefined : new Date(expiresAt).toISOString(),
});

async function redemptionInput(quota: Awaited<ReturnType<typeof connect>>["quota"]) {
	const row = (await quota({})).accounts[0];
	if (!row?.resetTarget) throw new Error("Expected an eligible row");
	return { index: row.index, target: row.resetTarget, confirm: true as const };
}

it("reads banked over applicable credits and keeps the usage plan when subscription disagrees", async () => {
	const { quota } = await fixture([account], { resetCredits: 0, resetCreditsApplicable: 0, planType: " free " });
	expect(await quota({})).toMatchObject({ accounts: [{ resetCredits: 0, planType: "free" }] });
	fetchSubscription.mockResolvedValueOnce(Response.json({ plan_type: "plus", active_until: endAt }));
	fetchSubscription.mockResolvedValueOnce(Response.json({ available_count: 1, credits: [available("banked")] }));
	expect(await quota({ subscriptions: true })).toMatchObject({ accounts: [{ resetCredits: 1, planType: "free" }] });
});

it("uses the 30-day quota to check freshness for a Free account without 5h or weekly quota", async () => {
	const { quota } = await fixture([account], {
		planType: "free",
		limits: [{ label: "30d", windowMinutes: 43200, usedPercent: 0, leftPercent: 100 }],
	});
	expect(await quota({})).toMatchObject({ stale: false, accounts: [{
		planType: "free", fiveHour: { remainingPercent: null }, weekly: { remainingPercent: null },
	}] });
	vi.mocked(Date.now).mockReturnValue(now + interval);
	expect(await quota({})).toMatchObject({ stale: true });
});

it("spends only the earliest nonexpired credit, deduplicates overlapping clicks, and hides stale quota", async () => {
	const { quota, redeemResetCredit, poolPath, contents, directory } = await fixture([account], { resetCredits: 3 });
	const input = await redemptionInput(quota);
	expect(input.target).not.toBe(createUsageAccountFingerprint(account));
	const deferred = Promise.withResolvers<Response>();
	fetchSubscription.mockReturnValueOnce(deferred.promise);
	fetchSubscription.mockResolvedValueOnce(Response.json({ credit: { id: "soon", status: "redeemed" } }));
	const first = redeemResetCredit(input);
	await vi.waitFor(() => expect(fetchSubscription).toHaveBeenCalledTimes(1));
	expect(await redeemResetCredit(input)).toEqual({ outcome: "unavailable" });
	deferred.resolve(Response.json({ available_count: 3, credits: [available("unknown"), available("expired", now),
		available("later", now + 120_000), available("soon", now + 60_000)] }));
	expect(await first).toEqual({ outcome: "redeemed" });
	const [, options] = fetchSubscription.mock.calls[1] ?? [];
	expect(options).toMatchObject({ method: "POST", body: JSON.stringify({ credit_id: "soon", redeem_request_id: createRedeemRequestId("soon") }) });
	expect(await quota({})).toMatchObject({ stale: true, accounts: [{ resetCredits: 2, fiveHour: { remainingPercent: null } }] });
	const { quota: reopened } = await connect(directory);
	expect(await reopened({})).toMatchObject({ stale: true, accounts: [{ fiveHour: { remainingPercent: null } }] });
	expect(await redeemResetCredit(input)).toEqual({ outcome: "unavailable" });
	expect(fetchSubscription).toHaveBeenCalledTimes(2);
	expect(await readFile(poolPath, "utf8")).toBe(contents);
});

it("clears only the redeemed account's persisted rate-limit and quota markers", async () => {
	const limited = {
		...account,
		rateLimitResetTimes: { codex: now + 180_000 },
		quotaExhaustedUntil: now + 240_000,
		quotaExhaustedStampAt: now - 1,
	};
	const otherLimited = { ...otherAccount,
		rateLimitResetTimes: { codex: now + 300_000 },
		quotaExhaustedUntil: now + 360_000,
		quotaExhaustedStampAt: now - 2,
	};
	const { poolPath, contents, directory } = await fixture([limited, otherLimited], { resetCredits: 1 });
	const manager = new AccountManager(undefined, { accounts: [limited, otherLimited], version: 3, activeIndex: 0 });
	const { quota, redeemResetCredit } = await connect(directory, {
		observeResetRecovery: target => observeResetRecovery(target, () => manager),
	});
	const input = await redemptionInput(quota);
	expect(manager.getCurrentOrNextForFamilySticky("codex")).toBeNull();
	expect(await readFile(poolPath, "utf8")).toBe(contents);
	fetchSubscription.mockResolvedValueOnce(Response.json({ credits: [available("reset")] }));
	fetchSubscription.mockResolvedValueOnce(Response.json({ credit: { id: "reset", status: "redeemed" } }));
	expect(await redeemResetCredit(input)).toEqual({ outcome: "redeemed" });
	const persisted: AccountStorageV3 = JSON.parse(await readFile(poolPath, "utf8"));
	expect(persisted.accounts).toMatchObject([account, otherLimited]);
	expect(persisted.accounts[0]?.rateLimitResetTimes ?? {}).toEqual({});
	expect(persisted.accounts[0]).not.toHaveProperty("quotaExhaustedUntil");
	expect(persisted.accounts[0]).not.toHaveProperty("quotaExhaustedStampAt");
	expect(manager.getCurrentOrNextForFamilySticky("codex")).toBe(manager.getAccountAt(0));
});

it.each([
	{ retry: "automatic at five minutes", input: automatic, retryAfter: interval },
	{ retry: "manual before five minutes", input: manual, retryAfter: 1 },
])("invalidates only the reset account during a pending refresh, then allows $retry", async ({ input: retryInput, retryAfter }) => {
	const { quota, redeemResetCredit, directory } = await fixture([account, otherAccount], { resetCredits: 1 });
	const { quota: otherQuota } = await connect(directory);
	const attemptAt = now + interval;
	vi.mocked(Date.now).mockReturnValue(attemptAt);
	const input = await redemptionInput(quota);
	// Keep unrelated billing reads from consuming the redemption responses.
	fetchSubscription.mockImplementation(async () => Response.json({ active_until: null }));
	await Promise.all([quota({ subscriptions: true }), otherQuota({ subscriptions: true })]);
	const beforeReset = Promise.withResolvers<OverviewResult>();
	const sibling = Promise.withResolvers<OverviewResult>();
	fetchOverview.mockImplementationOnce(() => beforeReset.promise).mockImplementationOnce(() => sibling.promise);
	const first = otherQuota(automatic);
	try {
		await vi.waitFor(() => expect(fetchedIndices()).toEqual([0, 1]));
		fetchSubscription.mockResolvedValueOnce(Response.json({ credits: [available("reset")] }));
		fetchSubscription.mockResolvedValueOnce(Response.json({ credit: { id: "reset", status: "redeemed" } }));
		expect(await redeemResetCredit(input)).toEqual({ outcome: "redeemed" });
		expect(await otherQuota({})).toMatchObject({ stale: true, accounts: [
			{ fiveHour: { remainingPercent: null } }, { fiveHour: { remainingPercent: 50 } },
		] });

		const second = quota(automatic);
		sibling.resolve({ reading: overviewRow(otherAccount, 1, 65) });
		beforeReset.resolve({ reading: overviewRow(account, 0, 5) });
		for (const result of await Promise.all([first, second])) {
			expect(result).toMatchObject({ stale: true, accounts: [
				{ fiveHour: { remainingPercent: null } }, { fiveHour: { remainingPercent: 65 } },
			] });
		}
		expect(fetchedIndices()).toEqual([0, 1]);
	} finally {
		sibling.resolve(undefined);
		beforeReset.resolve({ reading: overviewRow(account, 0, 5) });
		await first;
	}
	expect(await otherQuota({})).toMatchObject({ stale: true, accounts: [
		{ fiveHour: { remainingPercent: null } }, { fiveHour: { remainingPercent: 65 } },
	] });
	vi.mocked(Date.now).mockReturnValue(attemptAt + Math.min(retryAfter, interval - 1));
	await otherQuota(automatic);
	expect(fetchedIndices()).toEqual([0, 1]);

	vi.mocked(Date.now).mockReturnValue(attemptAt + retryAfter);
	fetchOverview.mockImplementation(async (_storage, index) => ({
		reading: index === 0 ? overviewRow(account, 0, 100) : overviewRow(otherAccount, 1, 65),
	}));
	expect(await quota(retryInput)).toMatchObject({ accounts: [
		{ fiveHour: { remainingPercent: 100 } }, { fiveHour: { remainingPercent: 65 } },
	] });
	expect(fetchedIndices().slice(2)).toContain(0);
});

it("rejects reindexed, expired, disabled, and deleted rows without listing credits", async () => {
	const other = { ...account, accountId: "FAKE_OTHER", refreshToken: "FAKE_OTHER_REFRESH" };
	const { quota, redeemResetCredit, poolPath } = await fixture([account, other]);
	const input = await redemptionInput(quota);
	for (const accounts of [[other, account], [{ ...account, expiresAt: now }], [{ ...account, enabled: false }], []]) {
		await writeFile(poolPath, JSON.stringify({ version: 3, accounts, activeIndex: 0 }));
		expect(await redeemResetCredit(input)).toEqual({ outcome: "unavailable" });
	}
	expect(fetchSubscription).not.toHaveBeenCalled();
});

it("does not consume when the authoritative count is zero and reports unverified POSTs as uncertain", async () => {
	const { quota, redeemResetCredit } = await fixture();
	const input = await redemptionInput(quota);
	fetchSubscription.mockResolvedValueOnce(Response.json({ available_count: 0, credits: [available("unused")] }));
	expect(await redeemResetCredit(input)).toEqual({ outcome: "unavailable" });
	expect(fetchSubscription).toHaveBeenCalledTimes(1);
	fetchSubscription.mockResolvedValueOnce(Response.json({ credits: [available("uncertain")] }));
	fetchSubscription.mockResolvedValueOnce(Response.json({ code: "FAKE_PRIVATE_ERROR" }));
	expect(await redeemResetCredit(input)).toEqual({ outcome: "uncertain" });
	const refreshed = await redemptionInput(quota);
	fetchSubscription.mockResolvedValueOnce(Response.json({ credits: [available("different")] }));
	expect(await redeemResetCredit(refreshed)).toEqual({ outcome: "unavailable" });
	expect(fetchSubscription).toHaveBeenCalledTimes(4);
});

async function selectAccount(
	quota: Awaited<ReturnType<typeof connect>>["quota"],
	index = 1,
): Promise<AccountSelection> {
	const row = (await quota({})).accounts.find((entry) => entry.index === index);
	if (typeof row?.accountTarget !== "string" || !row.accountTarget) throw new Error("Expected a manageable account row");
	return { index: row.index, target: row.accountTarget };
}

async function accountUpdateInput(
	quota: Awaited<ReturnType<typeof connect>>["quota"],
	action: UpdateAccountInput["action"],
	index = 1,
): Promise<UpdateAccountInput> {
	const target = await selectAccount(quota, index);
	return action === "remove" ? { ...target, action, confirm: true } : { ...target, action };
}

it("refreshes only the selected row's quota and subscription, without listing reset credits", async () => {
	const { quota } = await fixture([account, otherAccount], { resetCredits: 2 });
	const selected = await selectAccount(quota, 2);
	const { fetchReadOnlyOverviewAccount } = await vi.importActual<typeof import("../packages/core/lib/tui-quota-overview.js")>(
		"../packages/core/lib/tui-quota-overview.js",
	);
	fetchOverview.mockImplementation(fetchReadOnlyOverviewAccount);
	fetchSubscription.mockImplementation(async () => Response.json({ active_until: endAt }));
	const before = await quota({ subscriptions: true });
	expect(before.accounts[0]).toMatchObject({ subscriptionEndAt: endAt, resetCredits: 2, fiveHour: { remainingPercent: 50 } });
	vi.mocked(Date.now).mockReturnValue(endAt);
	fetchSubscription.mockClear().mockImplementation(async (url) => {
		switch (new URL(String(url)).pathname) {
			case "/backend-api/wham/usage":
				return Response.json({
					rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18_000, reset_after_seconds: 3_600 } },
					rate_limit_reset_credits: { available_count: 2, applicable_available_count: 1 },
				});
			case "/backend-api/subscriptions":
				return Response.json({ active_until: graceAt });
			default:
				return new Response(null, { status: 503 });
		}
	});

	const refreshed = await quota({ refresh: true, automatic: false, account: selected });
	const requests = fetchSubscription.mock.calls.map(([url, options]) => {
		const { pathname, searchParams } = new URL(String(url));
		const id = new Headers(options?.headers).get("chatgpt-account-id");
		return [pathname, id, searchParams.get("account_id")];
	});
	expect(requests).toHaveLength(2);
	expect(requests).toEqual(expect.arrayContaining([
		["/backend-api/wham/usage", otherAccount.accountId, null],
		["/backend-api/subscriptions", otherAccount.accountId, otherAccount.accountId],
	]));
	expect(refreshed.refreshTargetStale).not.toBe(true);
	expect(refreshed.accounts).toHaveLength(2);
	expect(refreshed.accounts[0]).toEqual(before.accounts[0]);
	expect(refreshed.accounts[1]).toMatchObject({
		index: 2, subscriptionEndAt: graceAt, updatedAt: endAt, fiveHour: { remainingPercent: 75 },
	});
});

it("returns a stale refresh target without fetching when the selected row is reindexed", async () => {
	const { quota, poolPath } = await fixture([account, otherAccount], { resetCreditsApplicable: 1 });
	const selected = await selectAccount(quota, 2);
	await writeFile(poolPath, JSON.stringify({ version: 3, accounts: [otherAccount, account], activeIndex: 0 }));

	const refreshed = await quota({ refresh: true, automatic: false, account: selected });
	expect(fetchOverview).not.toHaveBeenCalled();
	expect(fetchSubscription).not.toHaveBeenCalled();
	expect(refreshed.refreshTargetStale).toBe(true);
	const newSelection = await selectAccount(quota, 2);
	expect(newSelection.target).not.toBe(selected.target);
	expect(refreshed.accounts[1]?.accountTarget).toBe(newSelection.target);
});

it("rejects an account action after the row identity changes or the pool is reordered", async () => {
	const { quota, updateAccount, poolPath } = await fixture([account, otherAccount]);
	const input = await accountUpdateInput(quota, "remove");
	const replacement = { ...account, accountId: "FAKE_REPLACEMENT", refreshToken: "FAKE_REPLACEMENT_REFRESH" };
	for (const accounts of [[replacement, otherAccount], [otherAccount, account]]) {
		const contents = JSON.stringify({ version: 3, accounts, activeIndex: 0 });
		await writeFile(poolPath, contents);
		expect(await updateAccount(input)).toEqual({ outcome: "stale" });
		expect(await readFile(poolPath, "utf8")).toBe(contents);
	}
});

it("persists removal and remaps the global and per-family active indexes to surviving accounts", async () => {
	const third = { ...account, accountId: "FAKE_THIRD", refreshToken: "FAKE_THIRD_REFRESH" };
	const fourth = { ...account, accountId: "FAKE_FOURTH", refreshToken: "FAKE_FOURTH_REFRESH" };
	const { quota, updateAccount, poolPath } = await fixture([account, otherAccount, third, fourth], {}, {
		activeIndex: 3, activeIndexByFamily: { codex: 0, "gpt-6-sol": 2 },
	});
	expect(await updateAccount(await accountUpdateInput(quota, "remove", 2))).toEqual({
		outcome: "updated", native: { status: "unavailable" },
	});
	expect(JSON.parse(await readFile(poolPath, "utf8"))).toMatchObject({
		version: 3,
		accounts: [account, third, fourth],
		activeIndex: 2,
		activeIndexByFamily: { codex: 0, "gpt-6-sol": 1 },
	});
	expect(await quota({})).toMatchObject({ accounts: [{ index: 1, active: false }, { index: 2, active: false }, { index: 3, active: true }] });
});

it("rejects removal without explicit confirmation and leaves the pool unchanged", async () => {
	const { quota, updateAccount, poolPath, contents } = await fixture();
	const { index, target } = await accountUpdateInput(quota, "remove");
	// Invoke the registered handler directly to exercise its own confirmation guard.
	expect(await updateAccount({ index, target, action: "remove" } as UpdateAccountInput)).toEqual({ outcome: "failed" });
	expect(await readFile(poolPath, "utf8")).toBe(contents);
});

it("persists a disable without confirmation", async () => {
	const { quota, updateAccount, poolPath } = await fixture();
	expect(await updateAccount(await accountUpdateInput(quota, "disable"))).toEqual({ outcome: "updated" });
	expect(JSON.parse(await readFile(poolPath, "utf8"))).toMatchObject({ accounts: [{ ...account, enabled: false }] });
	expect(await quota({})).toMatchObject({ accounts: [{ enabled: false, resetTarget: null, accountTarget: expect.any(String) }] });
});

it("re-enables without confirmation and clears only the automatic disable note and auth-failure cooldown", async () => {
	const note = "Operator note.";
	const resetTimes = { codex: now + 180_000 };
	const { quota, updateAccount, poolPath } = await fixture([{
		...account,
		enabled: false,
		accountNote: `${note} ${AUTH_FAILURE_DISABLE_NOTE_MARKER}`,
		cooldownReason: "auth-failure",
		coolingDownUntil: now + 120_000,
		rateLimitResetTimes: resetTimes,
	}]);
	expect(await updateAccount(await accountUpdateInput(quota, "enable"))).toEqual({ outcome: "updated" });
	const persisted: AccountStorageV3 = JSON.parse(await readFile(poolPath, "utf8"));
	expect(persisted.accounts).toMatchObject([{ ...account, accountNote: note, rateLimitResetTimes: resetTimes }]);
	expect(persisted.accounts[0]).not.toHaveProperty("cooldownReason");
	expect(persisted.accounts[0]).not.toHaveProperty("coolingDownUntil");
	expect(await quota({})).toMatchObject({ accounts: [{ enabled: true }] });
});
