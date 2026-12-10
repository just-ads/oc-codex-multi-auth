import * as nodeModule from "node:module";
import type { Plugin } from "@opencode/plugin";
import type { Hooks, PluginInput } from "@opencode-ai/plugin";

(nodeModule as { enableCompileCache?: () => void }).enableCompileCache?.();

export { resolveDisplayEmail, resolveSeatSuffixes } from "./lib/account-display.js";
export { AccountManager, formatCooldown, formatWaitTime } from "./lib/accounts.js";
export { repairDoctorAccounts } from "./lib/accounts/doctor-repair.js";
export { observeResetRecovery } from "./lib/accounts/reset-recovery.js";
export { expandLegacyModelPoolKeys, getModelPoolAccountKey, isSeatPoolKey, matchesModelPoolAccountKey } from "./lib/accounts/pool-identity.js";
export { type RefreshAccountIdentity, buildRefreshInputs, findAccountIndexByIdentity, refreshAndPersistAccount } from "./lib/accounts/refresh-account.js";
export {
	clearRefreshedAccountsStaleState, clearUnchangedRecoveryState, findConflictingBusinessMemberCredentials,
	findDisabledAccountsWithFreshCredential, findDisabledTokenSourceDuplicates, findQuotaExhaustedAccounts,
	findStaleRecoverableAccounts,
} from "./lib/accounts/stale-state.js";
export { describeDisabledReason, hasAutoDisableNote, stripAutoDisableNote } from "./lib/accounts/state.js";
export { type WarmOutcome, warmAccounts } from "./lib/accounts/warm.js";
export { type WarmRecoveryObservation, recoverWarmedAccount } from "./lib/accounts/warm-recovery.js";
export { warmAccountWindow } from "./lib/accounts/warm-request.js";
export { formatPlanType } from "./lib/auth/plan-tier.js";
export { getCircuitBreakerSummary } from "./lib/circuit-breaker.js";
export { creditsLedger, getCreditsAccountKey } from "./lib/codex-credits.js";
export {
	type CodexResetConsumePayload, type CodexResetCredit, type CodexResetCreditsSummary,
	consumeCodexResetCredit, createRedeemRequestId, fetchCodexResetCredits, formatCodexResetConsumeResult,
	formatCodexResetCredit, parseCodexResetCredits, selectRedeemableCredit,
} from "./lib/codex-reset.js";
export {
	type CodexSubscriptionDates, type CodexUsageSummary, type UsagePoolMember,
	createUsageAccountFingerprint, createUsageAccountKey, deduplicateUsageAccountIndices, ensureCodexUsageAccessToken,
	fetchAccountSubscriptionDates, fetchCodexUsage, fetchCodexWorkspaceNames, formatResetCredits, formatSpendableUsageCredits,
	formatUsageCountdown, formatUsageLimitSummary, formatUsageLimitTitle, formatUsagePoolSummary,
	formatUsageResetTimestamp, formatUsageWindowLabel,
	getUsageAccountDedupeKey, getUsageLeftPercent, getUsageQuotaExhaustedResetAtMs, hasUsageWindow,
	isUsageQuotaRecovered, parseCodexUsagePayload, persistUsageQuotaExhaustion, persistUsageQuotaRecovery,
	resolveCodexUsageAccountId, resolveCodexUsageActiveAccount, spendableUsageCreditsValue,
	summarizeCodexErrorMessage, summarizeUsagePool, toUsageLimitPayload,
} from "./lib/codex-usage.js";
export {
	type ModelAccountPoolMode, type ModelAccountPoolMutation, type ModelAccountPoolMutationResult,
	type QuotaStatusAudience, type QuotaStatusConfig, type QuotaStatusScreen,
	getCodexTuiGlyphMode, getCodexTuiMaskEmail, getCodexTuiMaskEmailInQuotaDetails, getModelAccountPoolMode,
	getLimitsSort, getPerProjectAccounts, getQuotaDisplay, getQuotaStatus, loadPluginConfig, updateModelAccountPool,
} from "./lib/config.js";
export { PLUGIN_NAME, PROVIDER_ID } from "./lib/constants.js";
export type { RotationAccount, RotationInput, RotationObservation, RotationSelect, RotationWindow } from "./lib/custom-rotation/contract.js";
export { validateRotation } from "./lib/custom-rotation/validate.js";
export {
	CodexApiError, CodexError, CodexNetworkError, CodexTimeoutError, CodexValidationError,
	ConfigLockContentionError, ErrorCode, StorageError,
} from "./lib/errors.js";
export { readHostOpenAIOAuth } from "./lib/host-auth.js";
export { LOG_DIR, logWarn, maskString } from "./lib/logger.js";
export { CodexStatusRpc } from "./lib/opencode-v2-rpc.js";
export { formatPlanMultiplier } from "./lib/plan-allotment.js";
export {
	type PluginOrigin, describePluginOrigin, findReplacedLocalCheckout, getPluginOrigin, readPluginOriginHistory,
} from "./lib/plugin-origin.js";
export { MODEL_FAMILIES } from "./lib/prompts/codex.js";
export type { QuotaDisplayMode } from "./lib/quota-display.js";
export type { QuotaOverviewAccount, QuotaOverviewOptions } from "./lib/quota-overview.js";
export { getRefreshQueueMetrics } from "./lib/refresh-queue.js";
export { type RoutingVisibilitySnapshot, normalizeToolOutputFormat, renderJsonOutput } from "./lib/runtime.js";
export { setShutdownOwnsProcess } from "./lib/shutdown.js";
export {
	type AccountMetadataV3, type AccountStorageV3, createTimestampedBackupPath,
	exportAccounts, getStoragePath, importAccounts, loadAccounts, loadFlaggedAccounts, previewImportAccounts,
	setStoragePath, setStoragePathDirect, withAccountStorageTransaction,
} from "./lib/storage.js";
export { fsyncParentDirectory, renameWithWindowsRetry, writeFileAtomic } from "./lib/storage/atomic-write.js";
export { getCredentialArtifactRetentionLimit, pruneStorageArtifacts } from "./lib/storage/credential-snapshots.js";
export { getFlaggedAccountsPath, normalizeFlaggedStorage } from "./lib/storage/flagged.js";
export { getWorkspaceIdentityKey } from "./lib/storage/identity.js";
export {
	deleteFlaggedFromKeychain, deleteFromKeychain, isKeychainOptInEnabled, keychainIsAvailable,
	readFlaggedFromKeychain, readFromKeychain,
} from "./lib/storage/keychain.js";
export { normalizeAccountStorage } from "./lib/storage/normalize.js";
export {
	createStorageScope, getCurrentProjectRoot, getCurrentProjectStorageKey, getCurrentStoragePath, withPinnedStorageScope,
} from "./lib/storage/state.js";
export { withStorageTransaction } from "./lib/storage/transaction-lock.js";
export { type TableOptions, buildTableHeader, buildTableRow } from "./lib/table-formatter.js";
export type { MutableRef, ToolContext } from "./lib/tool-context.js";
export {
	type TuiQuotaOverviewSnapshot, type TuiQuotaSnapshot, TUI_QUOTA_CACHE_VERSION, clearTuiQuotaSnapshot, createTuiQuotaSnapshot, getTuiQuotaCachePath,
	getTuiQuotaOverviewCachePath, isFreshTuiQuotaSnapshot, isTuiQuotaSnapshot, readSessionQuotaEntry,
	readTuiQuotaOverviewSnapshot, readTuiQuotaSnapshot, writeTuiQuotaOverviewSnapshot, writeTuiQuotaSnapshot,
} from "./lib/tui-quota-cache.js";
export { fetchTuiQuotaOverview, mergeOverviewWithLatestAccount, toOverviewAccount, toQuotaOverviewAccounts } from "./lib/tui-quota-overview.js";
export { combineTuiQuotaOverviewReads, selectTuiQuotaPoolRows, toTuiQuotaTotal } from "./lib/tui-quota-total.js";
export {
	type CompactQuotaLimit, type CompactQuotaStatus, type QuotaPromptTone, formatPromptStatusText,
	formatQuotaCreditsStatusLines, formatQuotaDetailsText, formatQuotaOverviewStatusLines,
	formatQuotaResetsStatusLines, resolveQuotaOverviewTone, resolveQuotaPromptTone, withStatusPrefix,
} from "./lib/tui-status.js";
export { protectQuotaStatusSlot } from "./lib/tui-status-slot.js";
export {
	type BeginnerAccountSummary, type BeginnerDiagnosticFinding, buildBeginnerDoctorFindings,
	formatPromptCacheSnapshot, recommendBeginnerNextAction, summarizeBeginnerAccounts,
} from "./lib/ui/beginner.js";
export { displayWidth, sanitizeDisplayBlock, sanitizeDisplayText } from "./lib/ui/display-text.js";
export { formatUiBadge, formatUiHeader, formatUiItem, formatUiKeyValue, formatUiSection, paintUiText } from "./lib/ui/format.js";
export { type UiGlyphMode, resolveUiGlyphs, shouldUseColor } from "./lib/ui/theme.js";

export async function acquireCore(context: Plugin.Context) {
	const activation = await import("./activation.js");
	return activation.acquireCore(context);
}

export async function createPluginRuntime(options: Parameters<typeof import("./index-runtime.js").createPluginRuntime>[0]) {
	const runtime = await import("./index-runtime.js");
	return runtime.createPluginRuntime(options);
}

export async function acquireV1Runtime(input: PluginInput) {
	const activation = await import("./activation-v1.js");
	return activation.acquireV1Runtime(input);
}

export async function OpenAIOAuthPlugin(input: PluginInput): Promise<Hooks & { dispose: () => Promise<void> }> {
	const { runtime, run, release } = await acquireV1Runtime(input);
	const bind = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A) => run(() => fn(...args));
	try {
		await run(() => runtime.initializeHostAuth());
		const auth = runtime.auth;
		const loader = auth?.loader;
		return {
			// The host calls fetch and OAuth callbacks separately, after loader/authorize return.
			auth: auth && {
				...auth,
				loader: loader && bind(async (...args: Parameters<typeof loader>) => {
					const options = await loader(...args);
					return typeof options.fetch === "function" ? { ...options, fetch: bind(options.fetch as typeof fetch) } : options;
				}),
				methods: auth.methods.map((method) => method.type === "oauth" ? {
					...method,
					authorize: bind(async (inputs?: Record<string, string>) => {
						const result = await method.authorize(inputs);
						return result.method === "code"
							? { ...result, callback: (code: string) => run(() => result.callback(code)) }
							: { ...result, callback: () => run(() => result.callback()) };
					}),
				} : method),
			},
			"chat.headers": runtime["chat.headers"] && bind(runtime["chat.headers"]),
			event: async (input) => {
				if (input.event.type === "server.instance.disposed") await release();
				else await run(() => runtime.event?.(input));
			},
			dispose: release,
		};
	} catch (error) {
		await release();
		throw error;
	}
}

export async function setupDesktopQuota(context: Plugin.Context, tools?: import("./desktop-quota.js").DesktopResetRuntime) {
	const quota = await import("./desktop-quota.js");
	return quota.setupDesktopQuota(context, tools);
}

export default {
	id: "oc-codex-multi-auth-core",
	server: OpenAIOAuthPlugin,
	async setup(context: Plugin.Context) {
		const core = await acquireCore(context);
		return () => core.release();
	},
};
