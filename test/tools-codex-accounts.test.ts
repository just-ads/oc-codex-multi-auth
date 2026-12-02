import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodexAccountsTool } from "../packages/server/tools/codex-accounts.js";
import { loadAccounts } from "../packages/core/lib/storage.js";
import type { ToolContext } from "../packages/server/tools/index.js";

vi.mock("../packages/core/lib/storage.js", async (original) => ({
	...await original<typeof import("../packages/core/lib/storage.js")>(), loadAccounts: vi.fn(),
}));

const tool = createCodexAccountsTool({} as ToolContext);
const account = {
	accountId: "private-account", email: "private@example.com", accountLabel: "private-label",
	accessToken: "private-access", refreshToken: "private-refresh", addedAt: 0, lastUsed: 0,
};

afterEach(() => { vi.unstubAllGlobals(); });

describe("codex-accounts", () => {
	it("isolates failed and missing credentials, preserves false, and never echoes private fields", async () => {
		vi.mocked(loadAccounts).mockResolvedValue({
			version: 3, activeIndex: 1, accounts: [account, account, { ...account, expiresAt: 1 }, account],
		});
		const fetch = vi.fn()
			.mockResolvedValueOnce(new Response("private-error", { status: 403 }))
			.mockResolvedValueOnce(Response.json({ subscription: {
				active_start: "2026-11-01T00:00:00Z", active_until: 1e30, grace_period_end_timestamp: null,
				will_renew: false, is_delinquent: false, plan_type: "plus", billing_period: "monthly",
			} }))
			.mockResolvedValueOnce(Response.json({ active_until: null, plan_type: account.accessToken, billing_period: account.email }));
		vi.stubGlobal("fetch", fetch);
		const result = await tool.execute({ format: "json" }, {} as never) as string;
		expect(result).not.toContain("private");
		const report = JSON.parse(result);
		expect(report.totalAccounts).toBe(4);
		expect(report.accounts[1]).toEqual({
			index: 2, active: true, enabled: true, activeStartAt: "2026-11-01T00:00:00.000Z",
			activeUntilAt: null, gracePeriodEndAt: null, willRenew: false, isDelinquent: false,
			planType: "plus", billingPeriod: "monthly",
		});
		for (const i of [0, 2, 3]) expect(report.accounts[i]).toMatchObject({
			index: i + 1, activeStartAt: null, willRenew: null, isDelinquent: null, planType: null, billingPeriod: null,
		});
		expect(fetch).toHaveBeenCalledTimes(3);
		for (const [url, init] of fetch.mock.calls) {
			expect(url.pathname).toBe("/backend-api/subscriptions");
			expect(init.method).toBe("GET");
		}
	});

	it("reports an empty pool without making a request", async () => {
		vi.mocked(loadAccounts).mockResolvedValue(null);
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		expect(await tool.execute({}, {} as never)).toBe("No Codex accounts in this pool.");
		expect(fetch).not.toHaveBeenCalled();
	});
});
