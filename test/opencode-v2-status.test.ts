import { mkdtemp } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	overview: vi.fn(),
	cachedOverview: vi.fn(),
	promptStatus: vi.fn(),
	resetsParams: vi.fn(),
	projectRoot: null as string | null,
	storageDir: "",
	ensureAccessToken: vi.fn(),
	quotaStatus: undefined as Record<string, unknown> | undefined,
	realFormat: false,
	overviewAccounts: [] as unknown[],
}));

vi.mock("../packages/core/lib/config.js", async (original) => ({
	...await original<typeof import("../packages/core/lib/config.js")>(),
	loadPluginConfig: () => ({ codexTuiMaskEmail: true, quotaStatus: mocks.quotaStatus }),
	getCodexTuiMaskEmail: () => true,
}));
vi.mock("../packages/core/lib/storage.js", () => ({
	getStoragePath: () => join(mocks.storageDir, "accounts.json"),
	loadAccounts: async () => ({ activeIndex: 1, accounts: [
		{ email: "first@example.com", refreshToken: "private-refresh", accessToken: "private-access", enabled: false, addedAt: 1, lastUsed: 1 },
		{ accountLabel: "Work", email: "second@example.com", refreshToken: "another-refresh", addedAt: 1, lastUsed: 1 },
	] }),
}));
vi.mock("../packages/core/lib/storage/state.js", async (original) => ({
	...await original<typeof import("../packages/core/lib/storage/state.js")>(),
	getCurrentProjectRoot: () => mocks.projectRoot,
}));
vi.mock("../packages/core/lib/tui-quota-cache.js", async (original) => ({
	...await original<typeof import("../packages/core/lib/tui-quota-cache.js")>(),
	readTuiQuotaOverviewSnapshot: mocks.cachedOverview,
	TUI_QUOTA_OVERVIEW_CACHE_FILE: "overview.json",
}));
vi.mock("../packages/core/lib/tui-quota-overview.js", () => ({
	fetchTuiQuotaOverview: mocks.overview,
	toQuotaOverviewAccounts: () => mocks.overviewAccounts,
}));
vi.mock("../packages/core/lib/tui-status.js", async (original) => {
	const real = await original<typeof import("../packages/core/lib/tui-status.js")>();
	return {
		...real,
		formatPromptStatusText: (options: Parameters<typeof real.formatPromptStatusText>[0]) => {
			mocks.promptStatus(options);
			return mocks.realFormat ? real.formatPromptStatusText(options) : "quota";
		},
		formatQuotaResetsStatusLines: (params: unknown) => { mocks.resetsParams(params); return []; },
		formatQuotaOverviewStatusLines: (params: Parameters<typeof real.formatQuotaOverviewStatusLines>[0]) =>
			mocks.realFormat ? real.formatQuotaOverviewStatusLines(params) : ["pool 40%"],
	};
});
import { readV2Status, resetV2StatusThrottle } from "../packages/core/lib/opencode-v2-status.js";
vi.mock("../packages/core/lib/codex-usage.js", async (original) => ({
	...await original<typeof import("../packages/core/lib/codex-usage.js")>(),
	ensureCodexUsageAccessToken: mocks.ensureAccessToken,
}));
import { resolveDisplayEmail } from "../packages/core/lib/account-display.js";
import { createUsageAccountFingerprint } from "../packages/core/lib/codex-usage.js";
import { getSubscriptionCachePath, refreshSubscriptionSnapshot } from "../packages/core/lib/subscription-cache.js";
import { displayWidth } from "../packages/core/lib/ui/display-text.js";

beforeEach(async () => {
	resetV2StatusThrottle();
	mocks.storageDir = await mkdtemp(join(homedir(), "v2-status-test-"));
	mocks.ensureAccessToken.mockReset().mockRejectedValue(new Error("no synthetic token"));
	mocks.overview.mockReset();
	mocks.cachedOverview.mockReset();
	mocks.quotaStatus = undefined;
	mocks.projectRoot = null;
});

it("reports the effective account storage scope", async () => {
	mocks.overview.mockResolvedValue(null);
	expect((await readV2Status({ width: 80 })).accountStorage).toBe("global");
	mocks.projectRoot = "/tmp/opencode/project";
	expect((await readV2Status({ width: 80 })).accountStorage).toBe("project");
});

it("lists every account with masked identities even when quota is unavailable", async () => {
	mocks.overview.mockResolvedValue(null);
	const result = await readV2Status({ width: 80 });
	expect(result.accounts).toMatchObject([
		{ index: 1, label: resolveDisplayEmail("first@example.com", true), active: false, enabled: false },
		{ index: 2, label: "Work", active: true, enabled: true },
	]);
	expect(JSON.stringify(result)).not.toMatch(/private-refresh|private-access|another-refresh|first@example.com|second@example.com/);
});

it("uses a shared subscription reading without resolving credentials, then retains it on a failed boundary refresh", async () => {
	const at = 1_800_000_000_000;
	const clock = vi.spyOn(Date, "now").mockReturnValue(at);
	const account = { refreshToken: "another-refresh", addedAt: 1, lastUsed: 1 };
	const dates = {
		activeStartAt: at - 86_400_000, activeUntilAt: at + 60_000, gracePeriodEndAt: at + 120_000,
		willRenew: true, isDelinquent: false, billingPeriod: "monthly", planType: "plus",
	};
	try {
		expect(await refreshSubscriptionSnapshot(getSubscriptionCachePath(mocks.storageDir), account, async () => dates))
			.toMatchObject({ dates, status: "fresh" });
		mocks.overview.mockResolvedValue(null);
		const credentialReads = () => mocks.ensureAccessToken.mock.calls.filter(([options]) =>
			options.account.refreshToken === account.refreshToken).length;
		expect((await readV2Status({ width: 80 })).accounts[1]).toMatchObject(dates);
		expect(credentialReads()).toBe(0);

		clock.mockReturnValue(dates.activeUntilAt);
		expect((await readV2Status({ width: 80 })).accounts[1]).toMatchObject(dates);
		await readV2Status({ width: 80 });
		expect(credentialReads()).toBe(1);
	} finally {
		clock.mockRestore();
	}
});

it("shows independent means of known pool windows, including a disabled account but not an orphan row", async () => {
	const now = Date.now();
	const snapshot = { fetchedAt: now, accounts: [
		{ fingerprint: createUsageAccountFingerprint({ refreshToken: "private-refresh" }), limits: [
			{ label: "5h", windowMinutes: 300, leftPercent: 71 },
			{ label: "7d", windowMinutes: 10080, leftPercent: 0, resetAtMs: now },
		] },
		{ fingerprint: createUsageAccountFingerprint({ refreshToken: "another-refresh" }), limits: [
			{ label: "5h", windowMinutes: 300, leftPercent: 20 },
			{ label: "7d", windowMinutes: 10080, leftPercent: 87 },
		] },
		{ fingerprint: "removed-account", limits: [{ label: "5h", windowMinutes: 300, leftPercent: 1 }] },
	] };
	mocks.overview.mockResolvedValue(snapshot);
	const result = await readV2Status({ width: 80 });
	expect(mocks.promptStatus).toHaveBeenLastCalledWith(expect.objectContaining({
		quota: { type: "ready", stale: false, fetchedAt: now, limits: [
			{ label: "5h", windowMinutes: 300, leftPercent: 46 },
			{ label: "7d", windowMinutes: 10080, leftPercent: 87 },
		] },
	}));
	expect(result.accounts.map((account) => account.active)).toEqual([false, true]);
	expect(result.details).toContain("20% left");
	mocks.cachedOverview.mockResolvedValue({ ...snapshot, fetchedAt: now - 100, accounts: snapshot.accounts.map((row) =>
		row === snapshot.accounts[1] ? { ...row, fetchedAt: now + 1, limits: [{ label: "5h", windowMinutes: 300, leftPercent: 11 }] } : row) });
	await readV2Status({ width: 80 });
	expect(mocks.promptStatus).toHaveBeenLastCalledWith(expect.objectContaining({
		quota: expect.objectContaining({ limits: [{ label: "5h", windowMinutes: 300, leftPercent: 41 }] }),
	}));
});

it("does not re-fetch the pool on every poll while the snapshot stays stale", async () => {
	const stale = { fetchedAt: 0, accounts: [] };
	mocks.overview.mockResolvedValue(stale);
	mocks.cachedOverview.mockResolvedValue(stale);
	for (let poll = 0; poll < 5; poll += 1) await readV2Status({ width: 80 });
	expect(mocks.overview).toHaveBeenCalledTimes(1);
	expect(mocks.cachedOverview).toHaveBeenCalledTimes(4);
});

it("skips an empty resets screen instead of blanking the status line", async () => {
	mocks.quotaStatus = { mode: ["resets"] };
	const snapshot = { fetchedAt: Date.now(), accounts: [] };
	mocks.overview.mockResolvedValue(snapshot);
	mocks.cachedOverview.mockResolvedValue(snapshot);
	expect((await readV2Status({ width: 80 })).text).toBe("");

	resetV2StatusThrottle();
	mocks.quotaStatus = { mode: ["overview", "resets"], rotateMs: 1_000 };
	const seen = new Set<string>();
	const now = vi.spyOn(Date, "now");
	for (const at of [0, 1_000, 2_000, 3_000]) {
		now.mockReturnValue(at);
		seen.add((await readV2Status({ width: 80 })).text);
	}
	now.mockRestore();
	expect([...seen]).toEqual(["pool 40%"]);
});

it("keeps the fetched pool when writing its cache failed", async () => {
	mocks.quotaStatus = { mode: ["overview"] };
	mocks.overview.mockResolvedValue({ fetchedAt: Date.now(), accounts: [] });
	mocks.cachedOverview.mockResolvedValue(undefined);
	expect((await readV2Status({ width: 80 })).text).toBe("pool 40%");
	expect((await readV2Status({ width: 80 })).text).toBe("pool 40%");
	expect(mocks.overview).toHaveBeenCalledTimes(1);
});

it("passes resetsMinUsedPercent to the V2 resets screen", async () => {
	mocks.quotaStatus = { mode: ["resets"], resetsMinUsedPercent: 80 };
	mocks.overview.mockResolvedValue({ fetchedAt: Date.now(), accounts: [] });
	await readV2Status({ width: 80 });
	expect(mocks.resetsParams).toHaveBeenLastCalledWith(expect.objectContaining({ resetsMinUsedPercent: 80 }));
});


it.each([
	"OpenAI ",
	"中文 ",
	"e\u0301 ",
])("puts the V2 prefix %s before the line", async (prefix) => {
	mocks.overview.mockResolvedValue(null);
	mocks.quotaStatus = { prefix };
	expect((await readV2Status({ width: 80 })).text).toBe(`${prefix}quota`);
});

describe("V2 prefix width budget", () => {
	beforeEach(() => {
		mocks.realFormat = true;
		mocks.overview.mockResolvedValue({ fetchedAt: Date.now(), accounts: [{
			fingerprint: createUsageAccountFingerprint({ refreshToken: "another-refresh" }),
			limits: [
				{ label: "5h", windowMinutes: 300, leftPercent: 8 },
				{ label: "7d", windowMinutes: 10080, leftPercent: 83 },
			],
		}] });
	});
	afterEach(() => {
		mocks.realFormat = false;
		mocks.overviewAccounts = [];
	});

	it("takes the prefix out of the compact line's width tier without double-discounting", async () => {
		const bare = (await readV2Status({ width: 78 })).text;
		expect(bare).toMatch(/5h 8%.*7d 83%/);
		mocks.quotaStatus = { prefix: ">".repeat(42 - displayWidth(bare)) };
		expect((await readV2Status({ width: 78 })).text).toBe(`${mocks.quotaStatus.prefix}${bare}`);
	});

	it("hides the line when the prefix leaves no room", async () => {
		mocks.overviewAccounts = [1, 2, 3].map((index) => ({
			index,
			email: `user${index}@example.com`,
			planType: "plus",
			windows: [{ leftPercent: 40 + index, resetAtMs: Date.now() + 3 * 86_400_000, windowMinutes: 10_080 }],
		}));
		mocks.quotaStatus = { mode: "overview" };
		expect((await readV2Status({ width: 40 })).text).not.toBe("");
		mocks.quotaStatus = { mode: "overview", prefix: "\u4e2d".repeat(20) };
		expect((await readV2Status({ width: 40 })).text).toBe("");
	});
});
