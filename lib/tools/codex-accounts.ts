import { tool, type ToolDefinition } from "@opencode-ai/plugin/tool";
import { fetchAccountSubscriptionDates, type CodexSubscriptionDates } from "../codex-usage.js";
import { CodexApiError, CodexNetworkError, CodexTimeoutError } from "../errors.js";
import { normalizeToolOutputFormat, renderJsonOutput } from "../runtime.js";
import { loadAccounts, type AccountMetadataV3 } from "../storage.js";
import { TOOL_OUTPUT_FORMAT_DESCRIPTION, TOOL_OUTPUT_FORMAT_VALUES } from "./args.js";
import type { ToolContext } from "./index.js";
import { withToolErrorEnvelope } from "./output.js";

// These fields are free-form upstream strings. Do not echo arbitrary response
// text (which can include identifiers or credentials) into an agent session.
const plans = new Set(["free", "go", "plus", "prolite", "pro", "promax", "team", "business", "self_serve_business_prolite", "enterprise", "edu"]);
const periods = new Set(["day", "daily", "week", "weekly", "month", "monthly", "quarterly", "year", "yearly", "annual", "annually"]);
function known(value: string | null | undefined, values: ReadonlySet<string>) {
	const key = value?.toLowerCase();
	return key && values.has(key) ? key : null;
}

function isoDate(value: number | null | undefined) {
	return value === null || value === undefined ? null : new Date(value).toJSON();
}

async function readDates(account: AccountMetadataV3, signal?: AbortSignal): Promise<CodexSubscriptionDates | null> {
	// Unlike the TUI's background monitor, an agent inspection must not rotate
	// a single-use refresh token or update the stored credential.
	if (!account.accessToken || (account.expiresAt !== undefined && account.expiresAt <= Date.now())) return null;
	try {
		return await fetchAccountSubscriptionDates(account, account.accessToken, signal);
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof CodexApiError || error instanceof CodexNetworkError || error instanceof CodexTimeoutError) return null;
		throw error;
	}
}

export function createCodexAccountsTool(_ctx: ToolContext): ToolDefinition {
	return withToolErrorEnvelope("codex-accounts", tool({
		description: "Read subscriptions without refreshing credentials. Report one numbered row per account: active/enabled, plan, billing period, start, end, grace end (UTC), auto-renew and payment delinquency. Preserve unknown values. Use codex-list for account labels.",
		args: { format: tool.schema.enum(TOOL_OUTPUT_FORMAT_VALUES).optional().describe(TOOL_OUTPUT_FORMAT_DESCRIPTION) },
		async execute({ format }, context) {
			const outputFormat = normalizeToolOutputFormat(format);
			const pool = await loadAccounts();
			const accounts = [];
			for (const [i, account] of (pool?.accounts ?? []).entries()) {
				context?.abort?.throwIfAborted();
				const dates = await readDates(account, context?.abort);
				accounts.push({
					index: i + 1, active: i === pool?.activeIndex, enabled: account.enabled !== false,
					planType: known(dates?.planType, plans), billingPeriod: known(dates?.billingPeriod, periods),
					activeStartAt: isoDate(dates?.activeStartAt), activeUntilAt: isoDate(dates?.activeUntilAt),
					gracePeriodEndAt: isoDate(dates?.gracePeriodEndAt), willRenew: dates?.willRenew ?? null,
					isDelinquent: dates?.isDelinquent ?? null,
				});
			}
			if (outputFormat === "json") return renderJsonOutput({ totalAccounts: accounts.length, accounts });
			if (!accounts.length) return "No Codex accounts in this pool.";
			return accounts.map(row => [
				`Account ${row.index} (${row.active ? "active" : "not active"}, ${row.enabled ? "enabled" : "disabled"})`,
				`Plan: ${row.planType ?? "unknown"}`, `Billing: ${row.billingPeriod ?? "unknown"}`,
				`Start: ${row.activeStartAt ?? "unknown"}`, `End: ${row.activeUntilAt ?? "unknown"}`,
				`Grace end: ${row.gracePeriodEndAt ?? "unknown"}`, `Auto-renew: ${row.willRenew ?? "unknown"}`,
				`Payment delinquent: ${row.isDelinquent ?? "unknown"}`,
			].join(" | ")).join("\n");
		},
	}));
}
