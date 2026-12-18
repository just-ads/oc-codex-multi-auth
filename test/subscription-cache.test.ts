import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CodexSubscriptionDates } from "../packages/core/lib/codex-usage.js";
import type { AccountMetadataV3 } from "../packages/core/lib/storage.js";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const MINUTE = 60_000;
const THROTTLE = 30 * MINUTE;

const account = (id: string): AccountMetadataV3 => ({
	accountId: `FAKE_ACCOUNT_${id}`,
	accountUserId: `FAKE_SEAT_${id}`,
	organizationId: "FAKE_ORGANIZATION",
	accountLabel: `FAKE_LABEL_${id}`,
	email: `${id}@example.invalid`,
	refreshToken: `FAKE_REFRESH_${id}`,
	accessToken: `FAKE_ACCESS_${id}`,
	addedAt: NOW - MINUTE,
	lastUsed: NOW,
});

const primary = account("PRIMARY");
const secondary = { ...account("SECONDARY"), accountId: primary.accountId };
const dates: CodexSubscriptionDates = {
	activeStartAt: NOW - MINUTE,
	activeUntilAt: NOW + 60 * MINUTE,
	gracePeriodEndAt: NOW + 90 * MINUTE,
	willRenew: false,
	isDelinquent: true,
	billingPeriod: "monthly",
	planType: "plus",
};

const importCache = () => import("../packages/core/lib/subscription-cache.js");

describe("subscription cache", () => {
	let cache: Awaited<ReturnType<typeof importCache>>;
	let dir: string;
	let path: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "subscription-cache-"));
		cache = await importCache();
		path = cache.getSubscriptionCachePath(dir);
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it.each(["success", "null", "throw"] as const)("throttles a %s attempt for 30 minutes", async (outcome) => {
		const fetchDates = vi.fn(async () => {
			if (outcome === "throw") throw new Error("FAKE subscription failure");
			return outcome === "success" ? dates : null;
		});
		expect(cache.readSubscriptionSnapshot(path, primary, NOW)).toMatchObject({ status: "unknown" });
		const first = await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, NOW);
		expect(first).toMatchObject(outcome === "success"
			? { status: "fresh", dates, observedAt: NOW }
			: { status: "unknown" });
		expect(fetchDates).toHaveBeenCalledTimes(1);

		await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, NOW + THROTTLE - 1);
		expect(fetchDates).toHaveBeenCalledTimes(1);
		await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, NOW + THROTTLE);
		expect(fetchDates).toHaveBeenCalledTimes(2);
	});

	it("attempts each subscription boundary once despite failed refreshes and restarts", async () => {
		const activeUntilAt = NOW + 5 * MINUTE;
		const gracePeriodEndAt = NOW + 10 * MINUTE;
		const expiring = { ...dates, activeUntilAt, gracePeriodEndAt };
		const fetchDates = vi.fn<() => Promise<CodexSubscriptionDates | null>>()
			.mockResolvedValueOnce(expiring)
			.mockRejectedValueOnce(new Error("FAKE boundary failure"))
			.mockResolvedValue(null);
		await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, NOW);
		await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, activeUntilAt - 1);
		expect(fetchDates).toHaveBeenCalledTimes(1);

		const atActiveEnd = await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, activeUntilAt);
		expect(atActiveEnd).toMatchObject({ status: "stale", dates: expiring, observedAt: NOW, expiresAt: activeUntilAt, error: "unavailable" });
		expect(await readFile(path, "utf8")).not.toContain("FAKE boundary failure");
		expect(fetchDates).toHaveBeenCalledTimes(2);
		await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, activeUntilAt + 1);
		expect(fetchDates).toHaveBeenCalledTimes(2);

		vi.resetModules();
		cache = await importCache();
		await cache.loadSubscriptionCache(path);
		await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, gracePeriodEndAt - 1);
		expect(cache.readSubscriptionSnapshot(path, primary).error).toBe("unavailable");
		expect(fetchDates).toHaveBeenCalledTimes(2);
		const atGraceEnd = await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, gracePeriodEndAt);
		expect(atGraceEnd).toMatchObject({ dates: expiring, observedAt: NOW });
		expect(fetchDates).toHaveBeenCalledTimes(3);

		vi.resetModules();
		cache = await importCache();
		await cache.loadSubscriptionCache(path);
		await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, gracePeriodEndAt + 1);
		expect(fetchDates).toHaveBeenCalledTimes(3);
	});

	it("coalesces concurrent requests only for the same account and cache path", async () => {
		const otherDir = join(dir, "other");
		const otherPath = cache.getSubscriptionCachePath(otherDir);
		const pending = Promise.withResolvers<CodexSubscriptionDates>();
		const firstFetch = vi.fn(() => pending.promise);
		const joinedFetch = vi.fn(async () => dates);
		const secondDates = { ...dates, planType: "pro" };
		const otherDates = { ...dates, willRenew: true };
		const secondFetch = vi.fn(async () => secondDates);
		const otherFetch = vi.fn(async () => otherDates);

		const requests = [
			cache.refreshSubscriptionSnapshot(path, primary, firstFetch, NOW),
			cache.refreshSubscriptionSnapshot(path, primary, joinedFetch, NOW),
			cache.refreshSubscriptionSnapshot(path, secondary, secondFetch, NOW),
			cache.refreshSubscriptionSnapshot(otherPath, primary, otherFetch, NOW),
		];
		pending.resolve(dates);
		const [first, joined, second, other] = await Promise.all(requests);
		expect(firstFetch).toHaveBeenCalledTimes(1);
		expect(joinedFetch).not.toHaveBeenCalled();
		expect(secondFetch).toHaveBeenCalledTimes(1);
		expect(otherFetch).toHaveBeenCalledTimes(1);
		expect(first).toMatchObject({ status: "fresh", dates });
		expect(joined).toEqual(first);
		expect(second).toMatchObject({ status: "fresh", dates: secondDates });
		expect(other).toMatchObject({ status: "fresh", dates: otherDates });

		vi.resetModules();
		cache = await importCache();
		await cache.loadSubscriptionCache(path);
		await cache.loadSubscriptionCache(otherPath);
		expect(cache.readSubscriptionSnapshot(path, primary, NOW)).toEqual(first);
		expect(cache.readSubscriptionSnapshot(path, secondary, NOW)).toEqual(second);
		expect(cache.readSubscriptionSnapshot(otherPath, primary, NOW)).toEqual(other);
		expect(cache.readSubscriptionSnapshot(otherPath, secondary, NOW)).toMatchObject({ status: "unknown" });
	});

	it("persists the claim before fetching and lets a second runtime see its completion", async () => {
		const peerFetch = vi.fn(async () => dates);
		const owner = cache;
		vi.resetModules();
		const peer = await importCache();
		await owner.refreshSubscriptionSnapshot(path, primary, async () => {
			const waiting = await peer.refreshSubscriptionSnapshot(path, primary, peerFetch, NOW + 1);
			expect(waiting.status).toBe("unknown");
			return dates;
		}, NOW);
		const latest = await peer.refreshSubscriptionSnapshot(path, primary, peerFetch, NOW + 2);
		expect(latest).toMatchObject({ status: "fresh", dates, observedAt: NOW });
		expect(peerFetch).not.toHaveBeenCalled();
	});

	it("does not retry a peer's in-flight manual retry of a cached failure", async () => {
		const owner = cache;
		await owner.refreshSubscriptionSnapshot(path, primary, async () => {
			throw new Error("FAKE subscription failure");
		}, NOW);
		vi.resetModules();
		const peer = await importCache();
		await peer.loadSubscriptionCache(path);
		const retry = { retryFailure: true };
		const peerFetch = vi.fn(async () => dates);
		const ownerFetch = vi.fn(async () => {
			await peer.refreshSubscriptionSnapshot(path, primary, peerFetch, NOW, retry);
			return dates;
		});
		const recovered = await owner.refreshSubscriptionSnapshot(path, primary, ownerFetch, NOW, retry);
		expect(ownerFetch).toHaveBeenCalledTimes(1);
		expect(peerFetch).not.toHaveBeenCalled();
		expect(recovered).toMatchObject({ status: "fresh", dates });
		expect(recovered.error).toBeUndefined();
		await peer.loadSubscriptionCache(path);
		expect(peer.readSubscriptionSnapshot(path, primary, NOW)).toEqual(recovered);
	});

	it("persists safe subscription fields but not account identity, secrets, or extra response data", async () => {
		expect(dirname(path)).toBe(dir);
		const extra = { rawResponse: { secret: "FAKE_RAW_PAYLOAD" }, email: "fake-response@example.invalid" };
		const fetched = { ...dates, ...extra };
		await cache.refreshSubscriptionSnapshot(path, primary, async () => fetched, NOW);

		const raw = await readFile(path, "utf-8");
		for (const value of [
			primary.accountId, primary.accountUserId, primary.organizationId, primary.accountLabel,
			primary.email, primary.refreshToken, primary.accessToken, extra.rawResponse.secret, extra.email,
		]) {
			expect(raw).not.toContain(value);
		}
		if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);

		vi.resetModules();
		cache = await importCache();
		await cache.loadSubscriptionCache(path);
		const hydrated = cache.readSubscriptionSnapshot(path, primary, NOW + MINUTE);
		expect(hydrated).toMatchObject({ status: "fresh", observedAt: NOW, expiresAt: NOW + THROTTLE });
		expect(hydrated.dates).toEqual(dates);
	});

	it("retains the last successful observation when later refreshes fail", async () => {
		const fetchDates = vi.fn<() => Promise<CodexSubscriptionDates | null>>()
			.mockResolvedValueOnce(dates)
			.mockResolvedValueOnce(null)
			.mockRejectedValue(new Error("FAKE refresh failure"));
		await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, NOW);
		const stale = { dates, status: "stale", observedAt: NOW, expiresAt: NOW + THROTTLE };
		const expiredAt = NOW + THROTTLE;
		expect(cache.readSubscriptionSnapshot(path, primary, expiredAt)).toMatchObject(stale);
		expect(await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, expiredAt)).toMatchObject(stale);
		expect(await cache.refreshSubscriptionSnapshot(path, primary, fetchDates, expiredAt + THROTTLE)).toMatchObject(stale);
		expect(fetchDates).toHaveBeenCalledTimes(3);

		vi.resetModules();
		cache = await importCache();
		await cache.loadSubscriptionCache(path);
		expect(cache.readSubscriptionSnapshot(path, primary, expiredAt + THROTTLE + 1)).toMatchObject(stale);
	});
});
