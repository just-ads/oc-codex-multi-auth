import { afterEach, describe, expect, it, vi } from "vitest";

import {
	consumeCodexResetCredit,
	createRedeemRequestId,
	fetchCodexResetCredits,
	formatCodexResetConsumeResult,
	parseCodexResetCredits,
	selectRedeemableCredit,
	type CodexResetCreditsPayload,
} from "../packages/core/lib/codex-reset.js";
import { parseUsageResetCredits } from "../packages/core/lib/codex-usage.js";

const request = {
	accountId: "acct-1",
	accessToken: "access-token",
	organizationId: undefined,
	timeoutMs: 5_000,
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("parseCodexResetCredits", () => {
	it("normalizes credits and flags the redeemable ones", () => {
		const summary = parseCodexResetCredits({
			available_count: 1,
			credits: [
				{
					id: "RateLimitResetCredit_a",
					status: "available",
					reset_type: "free",
					granted_at: "2026-06-12",
					expires_at: "2026-07-12",
					title: "One free rate limit reset",
				},
				{ id: "RateLimitResetCredit_b", status: "redeemed" },
			],
		});

		expect(summary.availableCount).toBe(1);
		expect(summary.credits).toHaveLength(2);
		expect(summary.credits[0]).toMatchObject({
			id: "RateLimitResetCredit_a",
			isAvailable: true,
			resetType: "free",
			title: "One free rate limit reset",
		});
		expect(summary.credits[1]?.isAvailable).toBe(false);
	});

	it("derives the available count when the server omits it", () => {
		const summary = parseCodexResetCredits({
			credits: [
				{ id: "a", status: "available" },
				{ id: "b", status: "available" },
				{ id: "c", status: "expired" },
			],
		});

		expect(summary.availableCount).toBe(2);
	});

	it("derives the available count when the server states an unreadable one", () => {
		// `codex-limits` reads the same counter off the usage endpoint through
		// the shared `normalizeResetCreditCount`, so both surfaces agree on
		// what a sane count is. Only the fallback differs: this endpoint sends
		// the credits themselves and can count them, and the usage endpoint
		// does not.
		const credits = [
			{ id: "a", status: "available" },
			{ id: "b", status: "available" },
		];

		expect(parseCodexResetCredits({ available_count: 1.7, credits }).availableCount).toBe(2);
		expect(parseCodexResetCredits({ available_count: -1, credits }).availableCount).toBe(2);
		expect(
			parseCodexResetCredits({ available_count: Number.NaN, credits }).availableCount,
		).toBe(2);
	});

	it("drops credits without an id, since they cannot be redeemed", () => {
		const summary = parseCodexResetCredits({
			credits: [{ status: "available" }, { id: "  ", status: "available" }],
		});

		expect(summary.credits).toEqual([]);
	});

	it("tolerates an empty payload", () => {
		expect(parseCodexResetCredits({})).toEqual({
			availableCount: 0,
			credits: [],
		});
	});
});

describe("selectRedeemableCredit", () => {
	const summary = parseCodexResetCredits({
		credits: [
			{ id: "spent", status: "redeemed" },
			{ id: "first", status: "available" },
			{ id: "second", status: "available" },
		],
	});

	it("defaults to the first available credit", () => {
		expect(selectRedeemableCredit(summary)).toMatchObject({
			type: "selected",
			credit: { id: "first" },
		});
	});

	it("honors an explicit credit id", () => {
		expect(selectRedeemableCredit(summary, "second")).toMatchObject({
			type: "selected",
			credit: { id: "second" },
		});
	});

	it("refuses a credit that is not available rather than posting it", () => {
		expect(selectRedeemableCredit(summary, "spent")).toEqual({
			type: "not-found",
			creditId: "spent",
		});
	});

	it("reports when nothing is redeemable", () => {
		const spentOnly = parseCodexResetCredits({
			credits: [{ id: "spent", status: "redeemed" }],
		});
		expect(selectRedeemableCredit(spentOnly)).toEqual({ type: "none-available" });
	});
});

describe("fetchCodexResetCredits", () => {
	it("calls the credits endpoint with Codex auth headers", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(jsonResponse({ available_count: 1, credits: [] }));

		await fetchCodexResetCredits(request);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(
			"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
		);
		expect(init.method).toBe("GET");
		const headers = new Headers(init.headers);
		expect(headers.get("Authorization")).toBe("Bearer access-token");
		expect(headers.get("ChatGPT-Account-Id")).toBe("acct-1");
	});

	it("sanitizes bearer tokens out of an error body", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("denied for Bearer sk-secret-token-value", { status: 403 }),
		);

		await expect(fetchCodexResetCredits(request)).rejects.toThrow(
			/HTTP 403.*Bearer \[redacted\]/,
		);
	});
});

describe("consumeCodexResetCredit", () => {
	it("posts the credit id and the redeem request id", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(jsonResponse({ code: "ok" }));

		await consumeCodexResetCredit({
			...request,
			creditId: "credit-1",
			redeemRequestId: "redeem-1",
		});

		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(
			"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
		);
		expect(init.method).toBe("POST");
		expect(JSON.parse(String(init.body))).toEqual({
			credit_id: "credit-1",
			redeem_request_id: "redeem-1",
		});
		expect(new Headers(init.headers).get("content-type")).toBe(
			"application/json",
		);
	});
});

describe("createRedeemRequestId", () => {
	it("is stable for the same credit so the backend can dedupe a retried consume", () => {
		expect(createRedeemRequestId("credit-1")).toBe(
			createRedeemRequestId("credit-1"),
		);
	});

	it("differs across credits and is UUID-shaped", () => {
		const id = createRedeemRequestId("credit-1");
		expect(id).not.toBe(createRedeemRequestId("credit-2"));
		expect(id).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	});
});

describe("formatCodexResetConsumeResult", () => {
	it("summarizes the redeemed windows", () => {
		expect(
			formatCodexResetConsumeResult({
				code: "ok",
				windows_reset: ["primary", "secondary"],
				credit: { redeemed_at: "2026-07-14T00:00:00Z" },
			}),
		).toBe(
			"code=ok  redeemed=2026-07-14T00:00:00Z  windows_reset=primary, secondary",
		);
	});

	it("falls back to a plain confirmation when the payload is bare", () => {
		expect(formatCodexResetConsumeResult({})).toBe("redeemed");
	});
});

describe("codex-reset credit parsing under hostile payloads", () => {
	it("a null 200 body does not crash the credit parser", () => {
		expect(() => parseCodexResetCredits(null as unknown as CodexResetCreditsPayload)).not.toThrow();
	});

	it("a non-array credits field does not crash the credit parser", () => {
		expect(() =>
			parseCodexResetCredits({ credits: 5 } as unknown as CodexResetCreditsPayload),
		).not.toThrow();
		expect(() =>
			parseCodexResetCredits({ credits: { id: "x" } } as unknown as CodexResetCreditsPayload),
		).not.toThrow();
	});

	it("end to end: fetchCodexResetCredits on a null 200 body parses without throwing", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				new Response("null", { status: 200, headers: { "content-type": "application/json" } }),
			),
		);
		try {
			const payload = await fetchCodexResetCredits({
				accountId: "acct",
				accessToken: "tok",
				organizationId: undefined,
				timeoutMs: 1000,
			});
			expect(() => parseCodexResetCredits(payload)).not.toThrow();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("negative and fractional counts never render as redeemable", () => {
		expect(parseUsageResetCredits({ available_count: -1, applicable_available_count: -1 })).toBeNull();
		expect(parseUsageResetCredits({ available_count: 2.5 })).toBeNull();
		expect(parseUsageResetCredits({ available_count: 3, applicable_available_count: 5 })).toEqual({
			available: 3,
			applicableNow: null,
		});
	});
});
