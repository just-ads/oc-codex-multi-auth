import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createUsageAccountKey, type CodexSubscriptionDates } from "./codex-usage.js";
import type { AccountMetadataV3 } from "./storage.js";
import { isRefreshErrorCode, refreshErrorCode, type RefreshErrorCode } from "./refresh-error.js";
import { writeFileAtomic } from "./storage/atomic-write.js";
import { withStorageTransaction } from "./storage/transaction-lock.js";
import { getTuiQuotaCachePath } from "./tui-quota-cache.js";

const TTL = 30 * 60_000;
type Entry = { attemptedAt: number; observedAt: number | null; dates: CodexSubscriptionDates | null; resultAt?: number; error?: RefreshErrorCode };
type Entries = Record<string, Entry>;
const memory = new Map<string, Entries>();
const pending = new Map<string, Promise<SubscriptionSnapshot>>();

export type SubscriptionSnapshot = {
	error?: RefreshErrorCode;
	resultAt?: number;
	dates: CodexSubscriptionDates | null;
	status: "unknown" | "fresh" | "stale";
	observedAt: number | null;
	/** End of the observation's freshness, not necessarily the subscription term. */
	expiresAt: number | null;
};

export function getSubscriptionCachePath(stateDir?: string): string {
	return join(dirname(getTuiQuotaCachePath(stateDir)), "oc-codex-multi-auth-subscription.json");
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : null;
}

// Do not copy arbitrary upstream strings (including tokens) into a shared file.
function label(value: unknown, allowed: RegExp): string | null {
	const slug = typeof value === "string" ? value.trim().toLowerCase() : "";
	return allowed.test(slug) ? slug : null;
}

function normalizeDates(value: unknown): CodexSubscriptionDates | null {
	if (!record(value)) return null;
	const dates = {
		activeStartAt: timestamp(value.activeStartAt), activeUntilAt: timestamp(value.activeUntilAt),
		gracePeriodEndAt: timestamp(value.gracePeriodEndAt),
		willRenew: typeof value.willRenew === "boolean" ? value.willRenew : null,
		isDelinquent: typeof value.isDelinquent === "boolean" ? value.isDelinquent : null,
		billingPeriod: label(value.billingPeriod, /^(?:day|week|month|quarter|year|daily|weekly|monthly|quarterly|yearly|annual|annually)$/),
		planType: label(value.planType, /^(?:free|go|plus|pro|promax|prolite|team|business|self_serve_business_prolite|enterprise|edu)$/),
	};
	return Object.values(dates).some((field) => field !== null) ? dates : null;
}

async function readDisk(path: string): Promise<Entries> {
	let data: unknown;
	try { data = JSON.parse(await readFile(path, "utf8")); }
	catch (error) {
		if (error instanceof SyntaxError || (record(error) && error.code === "ENOENT")) return {};
		throw error;
	}
	const entries: Entries = {};
	if (!record(data) || data.version !== 1 || !record(data.entries)) return entries;
	for (const [key, raw] of Object.entries(data.entries)) {
		if (!/^[a-f0-9]{16}$/.test(key) || !record(raw)) continue;
		const attemptedAt = timestamp(raw.attemptedAt);
		if (attemptedAt === null) continue;
		const observedAt = timestamp(raw.observedAt);
		const dates = observedAt !== null && observedAt <= attemptedAt ? normalizeDates(raw.dates) : null;
		const resultAt = timestamp(raw.resultAt);
		entries[key] = { attemptedAt, dates, observedAt: dates ? observedAt : null,
			...(resultAt !== null && resultAt <= attemptedAt ? { resultAt, error: isRefreshErrorCode(raw.error) ? raw.error : undefined } : {}) };
	}
	return entries;
}

function remember(path: string, entries: Entries): void {
	const local = memory.get(path) ?? {};
	for (const [key, next] of Object.entries(entries)) {
		const old = local[key];
		// A read started before a commit can finish after it. Never regress a claim or its result.
		if (!old || next.attemptedAt > old.attemptedAt || (next.attemptedAt === old.attemptedAt &&
			(next.resultAt ?? next.observedAt ?? -1) >= (old.resultAt ?? old.observedAt ?? -1))) local[key] = next;
	}
	memory.set(path, local);
}

export async function loadSubscriptionCache(cachePath: string): Promise<void> {
	const path = resolve(cachePath);
	try { remember(path, await readDisk(path)); } catch { /* Optional cache; retain last known data. */ }
}

// A claim at/after a boundary consumes it, including on failure or process exit.
function deadline(at: number, dates: CodexSubscriptionDates | null): number {
	return Math.min(at + TTL, ...[dates?.activeUntilAt, dates?.gracePeriodEndAt].filter((t): t is number => typeof t === "number" && t > at));
}

function canRetry(entry: Entry, now: number, retryFailure: boolean): boolean {
	// A saved error can outlive its attempt while another process is fetching.
	return now >= deadline(entry.attemptedAt, entry.dates) ||
		(retryFailure && entry.error !== undefined && entry.resultAt === entry.attemptedAt);
}

function snapshot(entry: Entry | undefined, now: number): SubscriptionSnapshot {
	const outcome = { ...(entry?.error ? { error: entry.error } : {}), ...(entry?.resultAt !== undefined ? { resultAt: entry.resultAt } : {}) };
	if (!entry?.dates || entry.observedAt === null) return { ...outcome, dates: null, observedAt: null, expiresAt: null, status: "unknown" };
	const expiresAt = deadline(entry.observedAt, entry.dates);
	return { ...outcome, dates: { ...entry.dates }, observedAt: entry.observedAt, expiresAt,
		status: now < expiresAt && entry.attemptedAt === entry.observedAt ? "fresh" : "stale" };
}

export function readSubscriptionSnapshot(cachePath: string, account: AccountMetadataV3, now = Date.now()): SubscriptionSnapshot {
	return snapshot(memory.get(resolve(cachePath))?.[createUsageAccountKey(account)], now);
}

function update(path: string, key: string, change: (old: Entry | undefined) => Entry | undefined): Promise<boolean> {
	return withStorageTransaction<Entries, Entries, boolean>({
		storagePath: path, load: () => readDisk(path),
		persist: (entries) => writeFileAtomic(path, `${JSON.stringify({ version: 1, entries })}\n`),
		handler: async (entries, persist) => {
			remember(path, entries);
			const next = change(entries[key]);
			if (!next) return false;
			entries[key] = next;
			await persist(entries);
			remember(path, { [key]: next });
			return true;
		},
	});
}

export function refreshSubscriptionSnapshot(cachePath: string, account: AccountMetadataV3,
	fetchDates: () => Promise<CodexSubscriptionDates | null>, now = Date.now(),
	{ retryFailure = false }: { retryFailure?: boolean } = {}): Promise<SubscriptionSnapshot> {
	const path = resolve(cachePath);
	const key = createUsageAccountKey(account);
	const requestKey = `${path}\0${key}`;
	const inFlight = pending.get(requestKey);
	if (inFlight) return inFlight;
	const cached = memory.get(path)?.[key];
	if (cached && !canRetry(cached, now, retryFailure)) {
		if (cached.observedAt === cached.attemptedAt) return Promise.resolve(snapshot(cached, now));
		// A peer may still have been fetching when we read its claim. Pick up the
		// completed result without a lock or another network request.
		return loadSubscriptionCache(path).then(() => snapshot(memory.get(path)?.[key], now));
	}
	const request = (async () => {
		try {
			let attemptedAt = now;
			const claimed = await update(path, key, (old) => {
				if (old && !canRetry(old, now, retryFailure)) return undefined;
				// A manual retry may be claimed in the same millisecond as the failure.
				if (old) attemptedAt = Math.max(now, old.attemptedAt + 1);
				return { ...old, attemptedAt, dates: old?.dates ?? null, observedAt: old?.observedAt ?? null };
			});
			if (claimed) {
				let dates: CodexSubscriptionDates | null = null;
				let error: RefreshErrorCode | undefined;
				try {
					const report = await fetchDates();
					if (report === null) return snapshot(memory.get(path)?.[key], now); // Caller skipped this read.
					dates = normalizeDates(report); // Valid response without dates is not an error.
				} catch (cause) { error = refreshErrorCode(cause); }
				// A slow result must not overwrite a newer attempt made by a different process.
				await update(path, key, (old) => old?.attemptedAt === attemptedAt ? { ...old, resultAt: attemptedAt, error,
					...(dates ? { dates, observedAt: attemptedAt } : {}) } : undefined);
			}
		} catch { /* Shared cache unavailable: retain last known state. */ }
		return snapshot(memory.get(path)?.[key], now);
	})().finally(() => pending.delete(requestKey));
	pending.set(requestKey, request);
	return request;
}
