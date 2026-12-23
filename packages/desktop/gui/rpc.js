// Rune has no typed RPC client. Check the wire format from core/quota-rpc.ts
// before rendering a snapshot or acting on an account selection.
const RPC_ID = "oc-codex-multi-auth-desktop";
const refreshErrors = ["credentials", "timeout", "network", "unavailable"];
const resetOutcomes = ["redeemed", "redeemedCleanupFailed", "unavailable", "failed", "uncertain"];

function record(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
	return typeof value === "string" && value.trim().length > 0;
}

function timestamp(value) {
	return value === null || Number.isFinite(value);
}

function quotaWindow(value) {
	return record(value) && timestamp(value.resetAt) && (value.remainingPercent === null ||
		(Number.isFinite(value.remainingPercent) && value.remainingPercent >= 0 && value.remainingPercent <= 100));
}

function account(row) {
	if (!record(row) || !Number.isSafeInteger(row.index) || row.index < 1) return false;
	const errors = row.refreshErrors;
	return typeof row.active === "boolean" && typeof row.enabled === "boolean" &&
		(row.accountTarget === null || text(row.accountTarget)) && (row.resetTarget === null || text(row.resetTarget)) &&
		(row.displayName === undefined || text(row.displayName)) && (row.planType === null || text(row.planType)) &&
		(row.planWeight === undefined || (Number.isSafeInteger(row.planWeight) && row.planWeight > 0)) &&
		(row.isDelinquent === null || typeof row.isDelinquent === "boolean") &&
		timestamp(row.subscriptionEndAt) && timestamp(row.gracePeriodEndAt) && timestamp(row.updatedAt) &&
		(row.resetCredits === null || (Number.isSafeInteger(row.resetCredits) && row.resetCredits >= 0)) &&
		quotaWindow(row.fiveHour) && quotaWindow(row.weekly) &&
		(errors === undefined || (record(errors) &&
			(errors.quota === undefined || refreshErrors.includes(errors.quota)) &&
			(errors.subscription === undefined || refreshErrors.includes(errors.subscription))));
}

function client(Server, server, directory) {
	const options = { server, directory, timeout: 120 };
	async function call(method, input) {
		const res = await Server.RpcAsync(RPC_ID, method, input, options);
		if (!res.ok || !record(res.json?.output)) throw new Error("Quota RPC failed");
		return res.json.output;
	}

	return {
		async quota(input) {
			const data = await call("quota", input);
			if (typeof data.stale !== "boolean" || !Array.isArray(data.accounts) || !data.accounts.every(account) ||
				(data.refreshTargetStale !== undefined && data.refreshTargetStale !== true)) {
				throw new Error("Invalid quota snapshot");
			}
			return data;
		},
		async redeem(input) {
			const { outcome } = await call("redeemResetCredit", { ...input, confirm: true });
			if (!resetOutcomes.includes(outcome)) throw new Error("Invalid reset outcome");
			return outcome;
		},
		async update(input, action) {
			const result = await call("updateAccount", { ...input, action, ...(action === "remove" && { confirm: true }) });
			if (!["updated", "stale", "failed"].includes(result.outcome)) throw new Error("Invalid account outcome");
			return result;
		},
		async signOut(native) {
			if (!native) return "unavailable";
			if (["none", "ambiguous", "unavailable"].includes(native.status)) return native.status;
			const id = native.credentialID;
			if (native.status !== "matched" || !text(id) || id === "." || id === "..") return "unavailable";
			try {
				const path = `/api/credential/${Server.EncodeUri(id)}`;
				const res = await Server.RequestAsync("DELETE", path, undefined, options);
				return res.ok ? "success" : "uncertain";
			} catch {
				// A lost response does not mean the server missed the DELETE.
				return "uncertain";
			}
		},
	};
}

module.exports = { client };
