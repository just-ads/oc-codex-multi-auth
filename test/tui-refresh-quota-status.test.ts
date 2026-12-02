import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TuiPluginApi } from "@opencode-ai/plugin/tui";
import { createUsageAccountFingerprint, createUsageAccountKey } from "../packages/core/lib/codex-usage.js";
import { loadAccounts } from "../packages/core/lib/storage.js";
import { createStorageScope, setStoragePathDirect } from "../packages/core/lib/storage/state.js";
import {
	createTuiQuotaSnapshot, getTuiQuotaCachePath, getTuiQuotaOverviewCachePath,
	writeTuiQuotaSnapshot, writeSessionQuotaEntry, writeTuiQuotaOverviewSnapshot,
} from "../packages/core/lib/tui-quota-cache.js";
import { refreshQuotaStatusInner } from "../packages/server/tui-runtime.js";

vi.mock("../packages/core/lib/storage.js", async (original) => ({
	...await original<typeof import("../packages/core/lib/storage.js")>(),
	loadAccounts: vi.fn(),
}));

const accounts = ["active", "serving"].map((name) => ({
	email: `${name}@example.test`, accountId: `FAKE_${name}`, refreshToken: `FAKE_REFRESH_${name}`,
	addedAt: 1, lastUsed: 1,
}));

describe("V1 quota detail data", () => {
	let stateDir: string;
	const readDetails = (sessionID?: string) => createStorageScope()(() => {
		setStoragePathDirect(join(stateDir, "accounts.json"));
		return refreshQuotaStatusInner({ state: { path: { state: stateDir } } } as TuiPluginApi, sessionID);
	});

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-09-14T12:00:00Z"));
		stateDir = await mkdtemp(join(tmpdir(), "oc-codex-tui-quota-"));
		vi.mocked(loadAccounts).mockResolvedValue({ version: 3, activeIndex: 0, accounts });
	});

	afterEach(async () => {
		await rm(stateDir, { recursive: true, force: true });
		vi.useRealTimers();
	});

	it("uses the selected account's pooled detail instead of the old global latest cache", async () => {
		const fetchedAt = Date.now() - 100;
		const limits = [{ label: "5h", leftPercent: 61, windowMinutes: 300 }];
		await writeTuiQuotaOverviewSnapshot({ version: 1, fetchedAt,
			accounts: [{ index: 1, fingerprint: createUsageAccountFingerprint(accounts[0]!), limits }] },
		getTuiQuotaOverviewCachePath(stateDir));
		await writeTuiQuotaSnapshot(createTuiQuotaSnapshot({ fingerprint: createUsageAccountFingerprint(accounts[1]!),
			source: "headers", accountIndex: 2, limits: [{ label: "5h", leftPercent: 1 }] }), getTuiQuotaCachePath(stateDir));
		expect(await readDetails()).toMatchObject({ type: "ready", accountIndex: 1, limits });
	});

	it.each([true, false])("keeps a session's own account binding for details (with session limits: %s)", async (hasLimits) => {
		const account = accounts[1]!;
		const fingerprint = createUsageAccountFingerprint(account);
		const pooledLimits = [{ label: "5h", leftPercent: 40, windowMinutes: 300 }];
		const sessionLimits = [{ label: "5h", leftPercent: 29, windowMinutes: 300 }];
		await writeTuiQuotaOverviewSnapshot({ version: 1, fetchedAt: Date.now() - 100,
			accounts: [{ index: 2, fingerprint, limits: pooledLimits }] }, getTuiQuotaOverviewCachePath(stateDir));
		await writeSessionQuotaEntry("ses_bound", { accountKey: createUsageAccountKey(account), snapshot: createTuiQuotaSnapshot({
			fingerprint, source: "headers", limits: hasLimits ? sessionLimits : [],
		}) }, stateDir);
		expect(await readDetails("ses_bound")).toMatchObject({ type: "ready", accountIndex: 2,
			limits: hasLimits ? sessionLimits : pooledLimits });
	});

	it("reports missing quota when the current pool is absent", async () => {
		vi.mocked(loadAccounts).mockResolvedValue(null);
		expect(await readDetails()).toEqual({ type: "missing" });
	});
});
