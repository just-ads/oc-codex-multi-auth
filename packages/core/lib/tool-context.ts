import type {
	AccountManager,
	AccountSelectionExplainability,
} from "./accounts.js";
import type {
	AccountStorageV3,
	FlaggedAccountMetadataV1,
} from "./storage.js";
import type { UiRuntimeOptions } from "./ui/runtime.js";
import type {
	BeginnerAccountSnapshot,
	BeginnerDiagnosticSeverity,
	BeginnerRuntimeSnapshot,
} from "./ui/beginner.js";
import type { ModelFamily } from "./prompts/codex.js";
import type { RoutingVisibilitySnapshot, RuntimeMetrics } from "./runtime.js";

/**
 * Mutable reference wrapper.
 *
 * Used for plugin-closure state that tools both read and write
 * (e.g. `cachedAccountManager`). The plugin hands a single `MutableRef`
 * to every factory so writes made inside a tool propagate to the outer
 * closure and all other tools without depending on module-level state.
 */
export type MutableRef<T> = { current: T };

/**
 * Shared tool context.
 *
 * Every `codex-*` tool factory receives this object. Fields fall into
 * three groups:
 *
 * - Plugin-state refs (`cachedAccountManagerRef`, …) — mutable
 * - Read-only runtime handles (`runtimeMetrics`, `beginnerSafeModeRef`)
 * - Helper functions captured from the plugin closure
 *
 * The factory `create<Name>Tool(ctx)` returns a standard `tool({...})`
 * result. Keeping the surface in one type lets us evolve it without
	 * threading dozens of arguments through 24 call sites.
 *
 * The type lists the closure state and helpers used across the current
 * registry. Each tool only destructures the subset it uses.
 */
export interface ToolContext {
	// --- Mutable plugin-closure state ---------------------------------------
	cachedAccountManagerRef: MutableRef<AccountManager | null>;
	accountManagerPromiseRef: MutableRef<Promise<AccountManager> | null>;
	reloadCachedAccountManager: () => Promise<void>;
	reloadAccountManagerAfterWrite: () => Promise<void>;
	/** Capture the pool before the picker opens. Invoke committed under the write lease. */
	prepareAccountSwitch: () => <T>(write: (check: () => void, committed: (index: number) => void) => Promise<T>, signal?: AbortSignal) => Promise<T | undefined>;

	// --- Read-only plugin-closure state -------------------------------------
	runtimeMetrics: RuntimeMetrics;
	beginnerSafeModeRef: { readonly current: boolean };

	// --- Closure helpers ----------------------------------------------------
	resolveUiRuntime: () => UiRuntimeOptions;
	getStatusMarker: (
		ui: UiRuntimeOptions,
		status: "ok" | "warning" | "error",
	) => string;
	formatCommandAccountLabel: (
		account:
			| {
					email?: string;
					accountId?: string;
					accountUserId?: string;
					accountLabel?: string;
					accountTags?: string[];
					accountNote?: string;
			  }
			| undefined,
		index: number,
		options?: {
			maskEmail?: boolean;
			peerAccounts?: readonly ({ accountUserId?: string } | undefined)[];
			omitSeat?: boolean;
		},
	) => string;
	resolveMaskEmail: () => boolean;
	normalizeAccountTags: (raw: string) => string[];
	supportsInteractiveMenus: () => boolean;
	promptAccountIndexSelection: (
		ui: UiRuntimeOptions,
		storage: AccountStorageV3,
		title: string,
	) => Promise<number | null>;
	resolveActiveIndex: (
		storage: {
			activeIndex: number;
			activeIndexByFamily?: Partial<Record<ModelFamily, number>>;
			accounts: unknown[];
		},
		family?: ModelFamily,
	) => number;
	getRateLimitResetTimeForFamily: (
		account: { rateLimitResetTimes?: Record<string, number | undefined> },
		now: number,
		family: ModelFamily,
	) => number | null;
	formatRateLimitEntry: (
		account: { rateLimitResetTimes?: Record<string, number | undefined> },
		now: number,
		family?: ModelFamily,
	) => string | null;
	formatQuotaExhaustionEntry: (
		account: { quotaExhaustedUntil?: number },
		now: number,
	) => string | null;
	buildJsonAccountIdentity: (
		index: number,
		options?: {
			includeSensitive?: boolean;
			account?: {
				email?: string;
				accountId?: string;
				accountUserId?: string;
				accountLabel?: string;
				accountTags?: string[];
				accountNote?: string;
			};
			label?: string;
			peerAccounts?: readonly ({ accountUserId?: string } | undefined)[];
		},
	) => Record<string, unknown>;
	buildRoutingVisibilitySnapshot: (overrides?: {
		modelFamily?: ModelFamily | null;
		effectiveModel?: string | null;
		quotaKey?: string | null;
		selectedAccountIndex?: number | null;
		selectionExplainability?: AccountSelectionExplainability[];
	}) => RoutingVisibilitySnapshot;
	appendRoutingVisibilityText: (
		lines: string[],
		routing: RoutingVisibilitySnapshot,
		options?: { includeExplainability?: boolean },
	) => void;
	appendRoutingVisibilityUi: (
		ui: UiRuntimeOptions,
		lines: string[],
		routing: RoutingVisibilitySnapshot,
		options?: { includeExplainability?: boolean },
	) => void;
	toBeginnerAccountSnapshots: (
		storage: AccountStorageV3,
		activeIndex: number,
		now: number,
	) => BeginnerAccountSnapshot[];
	getBeginnerRuntimeSnapshot: () => BeginnerRuntimeSnapshot;
	formatDoctorSeverity: (
		ui: UiRuntimeOptions,
		severity: BeginnerDiagnosticSeverity,
	) => string;
	formatDoctorSeverityText: (severity: BeginnerDiagnosticSeverity) => string;
	buildSetupChecklistState: () => Promise<{
		now: number;
		storage: AccountStorageV3 | null;
		activeIndex: number;
		snapshots: BeginnerAccountSnapshot[];
		runtime: BeginnerRuntimeSnapshot;
		checklist: ReturnType<
			typeof import("./ui/beginner.js").buildBeginnerChecklist
		>;
		summary: ReturnType<
			typeof import("./ui/beginner.js").summarizeBeginnerAccounts
		>;
		nextAction: string;
	}>;
	renderSetupChecklistOutput: (
		ui: UiRuntimeOptions,
		state: Awaited<ReturnType<ToolContext["buildSetupChecklistState"]>>,
	) => string;
	runSetupWizard: (
		ui: UiRuntimeOptions,
		state: Awaited<ReturnType<ToolContext["buildSetupChecklistState"]>>,
	) => Promise<string>;
	invalidateAccountManagerCache: (clearedSnapshots?: Readonly<AccountStorageV3["accounts"]>) => void;
	onResetRedeemed?: () => void;
	observeResetRecovery?: (target: AccountStorageV3["accounts"][number], retired?: AccountManager | null) => () => Promise<boolean>;
	upsertFlaggedAccountRecord: (
		accounts: FlaggedAccountMetadataV1[],
		record: FlaggedAccountMetadataV1,
	) => void;
}
