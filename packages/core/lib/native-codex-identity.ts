import { extractAccountId, extractAccountUserId } from "./auth/token-utils.js";

const methods = new Set(["chatgpt-browser", "chatgpt-headless", "codex-multi-0", "codex-multi-1", "codex-multi-2", "codex-multi-3"]);

export function isNativeCodexMethod(method: unknown): boolean {
	return typeof method === "string" && methods.has(method);
}

export function nativeCodexClaims(access?: string) {
	return { workspace: extractAccountId(access), member: extractAccountUserId(access) };
}
