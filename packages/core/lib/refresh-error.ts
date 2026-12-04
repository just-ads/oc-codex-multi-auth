import { CodexApiError, CodexAuthError, CodexNetworkError, CodexTimeoutError } from "./errors.js";

export const refreshErrorCodes = ["credentials", "timeout", "network", "unavailable"] as const;
export type RefreshErrorCode = typeof refreshErrorCodes[number];

export function isRefreshErrorCode(value: unknown): value is RefreshErrorCode {
	return refreshErrorCodes.some(code => code === value);
}

export function refreshErrorCode(error: unknown): RefreshErrorCode {
	if (error instanceof CodexTimeoutError) return "timeout";
	if (error instanceof CodexNetworkError || (error instanceof CodexAuthError && error.refreshFailureReason === "network_error")) return "network";
	if ((error instanceof CodexApiError && (error.status === 401 || error.status === 403)) ||
		(error instanceof CodexAuthError && !error.retryable)) return "credentials";
	return "unavailable";
}
