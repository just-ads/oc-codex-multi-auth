import type { TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui";
import type { Event } from "@opencode-ai/sdk/v2";
import type { JSX } from "@opentui/solid";
import { dirname } from "node:path";

import {
	PROVIDER_ID,
	getCodexTuiGlyphMode,
	getCodexTuiMaskEmail,
	getCodexTuiMaskEmailInQuotaDetails,
	getPerProjectAccounts,
	getQuotaDisplay,
	getQuotaStatus,
	loadPluginConfig,
	type QuotaStatusAudience,
	type QuotaStatusConfig,
	type QuotaStatusScreen,
	type QuotaDisplayMode,
	type QuotaOverviewOptions,
	fetchTuiQuotaOverview,
	toQuotaOverviewAccounts,
	createUsageAccountFingerprint,
	createUsageAccountKey,
	resolveCodexUsageActiveAccount,
	formatPromptStatusText,
	formatQuotaDetailsText,
	formatQuotaCreditsStatusLines,
	formatQuotaOverviewStatusLines,
	formatQuotaResetsStatusLines,
	resolveQuotaOverviewTone,
	resolveQuotaPromptTone,
	withStatusPrefix,
	type CompactQuotaStatus,
	type QuotaPromptTone,
	getTuiQuotaOverviewCachePath,
	isFreshTuiQuotaSnapshot,
	readSessionQuotaEntry,
	readTuiQuotaOverviewSnapshot,
	type TuiQuotaOverviewSnapshot,
	combineTuiQuotaOverviewReads,
	selectTuiQuotaPoolRows,
	toTuiQuotaTotal,
	createStorageScope,
	getStoragePath,
	setStoragePath,
	loadAccounts,
	type AccountStorageV3,
	protectQuotaStatusSlot,
	displayWidth,
	type UiGlyphMode,
} from "@ads/oc-codex-multi-auth-core";
export { protectQuotaStatusSlot };

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const EVENT_REFRESH_DEBOUNCE_MS = 750;
const CACHE_POLL_INTERVAL_MS = 1_000;
// The status line is the one surface that reads this configuration once and
// then renders it for the rest of the session, so it is the only one where an
// edit would otherwise need a restart to be seen. `loadPluginConfig` already
// re-reads the file on every call and only skips re-parsing when the bytes are
// unchanged, so polling it costs one read of a file measured in hundreds of
// bytes.
const CONFIG_POLL_INTERVAL_MS = 2_000;
// Re-reading three numbers off the laid-out node, which is cheap enough to do
// often and has to be: the first pass happens before any layout exists, and
// until it is picked up the line is budgeting against the whole terminal.
const LAYOUT_MEASURE_INTERVAL_MS = 500;

type SolidRuntime = Pick<
	typeof import("@opentui/solid"),
	"createElement" | "spread"
> &
	Pick<typeof import("solid-js"), "createSignal" | "onCleanup">;

type QuotaOverviewState =
	| { type: "loading" | "missing" | "unavailable" }
	| { type: "ready"; snapshot: TuiQuotaOverviewSnapshot };

function withTuiQuotaStorage<T>(api: TuiPluginApi, operation: () => T): T {
	// The V1 terminal can run apart from the provider plugin. Resolve its own
	// location instead of relying on the server's module-level storage path.
	const directory = api.state.path.directory;
	if (!directory) return operation();
	return createStorageScope()(() => {
		setStoragePath(getPerProjectAccounts(loadPluginConfig()) ? directory : null);
		return operation();
	});
}

const inFlightOverview = new Map<string, Promise<TuiQuotaOverviewSnapshot | undefined>>();

function refreshQuotaOverview(cachePath: string, pool: AccountStorageV3) {
	const pending = inFlightOverview.get(cachePath);
	if (pending) return pending;
	const refresh = fetchTuiQuotaOverview({ cachePath, loadStorage: () => Promise.resolve(pool) })
		.finally(() => { inFlightOverview.delete(cachePath); });
	inFlightOverview.set(cachePath, refresh);
	return refresh;
}

export function refreshQuotaStatusInner(
	api: TuiPluginApi,
	sessionID?: string,
): Promise<CompactQuotaStatus> {
	return withTuiQuotaStorage(api, async (): Promise<CompactQuotaStatus> => {
		try {
			const pool = await loadAccounts();
			if (!pool?.accounts.length) return { type: "missing" };
			const entry = await readSessionQuotaEntry(sessionID, api.state.path.state) ?? await readSessionQuotaEntry(sessionID);
			const sessionIndex = entry ? pool.accounts.findIndex((account) => createUsageAccountKey(account) === entry.accountKey) : -1;
			const selected = sessionIndex >= 0
				? { index: sessionIndex, account: pool.accounts[sessionIndex] }
				: resolveCodexUsageActiveAccount(pool);
			if (!selected?.account) return { type: "missing" };
			const { account, index } = selected;
			const fingerprint = createUsageAccountFingerprint(account);
			const cachePath = getTuiQuotaOverviewCachePath(dirname(getStoragePath()));
			const session = sessionIndex >= 0 && entry?.snapshot.limits.length ? entry.snapshot : undefined;
			const cached = await readTuiQuotaOverviewSnapshot(cachePath);
			const cachedRow = cached?.accounts.find((row) => row.fingerprint === fingerprint);
			const cachedAt = cachedRow ? cachedRow.fetchedAt ?? cached?.fetchedAt : undefined;
			const latestAt = Math.max(session?.fetchedAt ?? -Infinity, cachedAt ?? -Infinity);
			const snapshot = isFreshTuiQuotaSnapshot({ fetchedAt: latestAt })
				? cached : await refreshQuotaOverview(cachePath, pool);
			const row = snapshot?.accounts.find((candidate) => candidate.fingerprint === fingerprint);
			const rowTime = row?.fetchedAt ?? snapshot?.fetchedAt;
			const metadata = { type: "ready" as const, accountIndex: index + 1, accountCount: pool.accounts.length,
				accountEmail: account.email, accountLabel: account.accountLabel, fingerprint };
			if (session && (!row || rowTime === undefined || session.fetchedAt >= rowTime)) {
				return { ...session, ...metadata, accountLabel: metadata.accountLabel ?? session.accountLabel,
					stale: !isFreshTuiQuotaSnapshot(session) };
			}
			if (!row || rowTime === undefined) return { type: "unavailable" };
			return { ...metadata, limits: row.limits, source: "usage", planType: row.planType,
				fetchedAt: rowTime, stale: !isFreshTuiQuotaSnapshot({ fetchedAt: rowTime }) };
		} catch {
			return { type: "unavailable" };
		}
	});
}

export function shouldRefreshQuotaForEvent(event: Event): boolean {
	switch (event.type) {
		case "message.updated":
			return (
				event.properties.info.role === "assistant" &&
				typeof event.properties.info.time.completed === "number"
			);
		case "message.part.updated": {
			const { part } = event.properties;
			if (part.type === "step-finish") return true;
			if (part.type !== "tool") return false;
			return (
				part.state.status === "completed" || part.state.status === "error"
			);
		}
		case "session.idle":
		case "session.error":
			return true;
		case "session.status":
			return event.properties.status.type === "idle";
		default:
			return false;
	}
}

type PromptStatusOptions = {
	maskEmail: boolean;
	maskEmailInQuotaDetails: boolean;
	quotaDisplay: QuotaDisplayMode;
	quotaStatus: QuotaStatusConfig;
	glyphMode: UiGlyphMode;
};

export function readPromptStatusOptions(): PromptStatusOptions {
	const pluginConfig = loadPluginConfig();
	return {
		maskEmail: getCodexTuiMaskEmail(pluginConfig),
		maskEmailInQuotaDetails: getCodexTuiMaskEmailInQuotaDetails(pluginConfig),
		quotaDisplay: getQuotaDisplay(pluginConfig),
		quotaStatus: getQuotaStatus(pluginConfig),
		glyphMode: getCodexTuiGlyphMode(pluginConfig),
	};
}

/**
 * Whether two readings of the configuration would render the same line.
 *
 * Compared field by field rather than by identity: every poll builds a fresh
 * object, so identity always differs and pushing it into a signal would
 * re-render the status line every two seconds forever.
 */
export function samePromptStatusOptions(
	left: PromptStatusOptions,
	right: PromptStatusOptions,
): boolean {
	const leftStatus = left.quotaStatus;
	const rightStatus = right.quotaStatus;
	return (
		left.maskEmail === right.maskEmail &&
		left.maskEmailInQuotaDetails === right.maskEmailInQuotaDetails &&
		left.quotaDisplay === right.quotaDisplay &&
		left.glyphMode === right.glyphMode &&
		leftStatus.screens.length === rightStatus.screens.length &&
		leftStatus.screens.every(
			(screen, position) => screen === rightStatus.screens[position],
		) &&
		leftStatus.rotateMs === rightStatus.rotateMs &&
		leftStatus.layout === rightStatus.layout &&
		leftStatus.accountNames === rightStatus.accountNames &&
		leftStatus.order === rightStatus.order &&
		leftStatus.multipliers === rightStatus.multipliers &&
		leftStatus.allotment === rightStatus.allotment &&
		leftStatus.resetTimes === rightStatus.resetTimes &&
		leftStatus.resetCredits === rightStatus.resetCredits &&
		leftStatus.recovery === rightStatus.recovery &&
		leftStatus.resetsMinUsedPercent === rightStatus.resetsMinUsedPercent &&
		leftStatus.rows === rightStatus.rows &&
		leftStatus.prefix === rightStatus.prefix &&
		leftStatus.showFor === rightStatus.showFor
	);
}

/**
 * What the renderer actually gave this slot, once it has laid the prompt out.
 *
 * The terminal's own width is the wrong budget for a line sharing its row with
 * a sidebar, and wrong by an amount nothing in this plugin can derive - so the
 * row is measured instead of computed.
 */
type StatusSlotMetrics = {
	/** Columns this line may spend, or nothing when the prompt is unreadable. */
	availableChars?: number;
};

type LayoutNode = {
	width?: unknown;
	primaryAxis?: unknown;
	parent?: unknown;
	getChildren?: unknown;
};

/**
 * Columns on the prompt's bottom row that belong to the model label beside
 * this line, plus the gap between them.
 *
 * A constant rather than the label's measured width, and that is the whole
 * point. The row lays both boxes out by their content, so a label with no room
 * left is SHRUNK to whatever this line did not take - measuring it would make
 * the budget a function of the line's own length, and every render would
 * ratchet it further down. The row's width is the one number on that row that
 * this line cannot influence.
 *
 * 40 is measured against the real TUI: "Build - Big Pickle OpenCode Zen" is 31
 * characters, and at 80 columns a 48-character line was ellipsized through its
 * middle AND pushed the label onto a second row.
 */
const PROMPT_LABEL_RESERVED_CHARS = 40;
const MAX_LAYOUT_WALK_DEPTH = 8;

function asLayoutNode(value: unknown): LayoutNode | undefined {
	return typeof value === "object" && value !== null ? value : undefined;
}

function layoutSize(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: undefined;
}

function layoutChildren(node: LayoutNode): LayoutNode[] {
	if (typeof node.getChildren !== "function") return [];
	try {
		const children: unknown = node.getChildren();
		if (!Array.isArray(children)) return [];
		return children
			.map((child) => asLayoutNode(child))
			.filter((child): child is LayoutNode => Boolean(child));
	} catch {
		return [];
	}
}

/**
 * Measure the row this line sits on, by walking up to it.
 *
 * The walk looks for the nearest ancestor laid out as a row with something else
 * in it - the prompt's bottom row, where the model label is the something else.
 * That row stretches to the prompt's inner width, which is the number the
 * terminal width fails to be whenever a sidebar is open, and the only number on
 * that row this line does not influence.
 *
 * Every hop is guarded and the whole thing returns nothing rather than a guess:
 * before the first layout pass there are no widths to read, and a host that
 * rearranges its prompt must degrade to the width heuristic rather than compute
 * a budget from numbers that no longer mean what they did.
 */
export function measureStatusSlot(node: unknown): StatusSlotMetrics {
	const chain: LayoutNode[] = [];
	let current = asLayoutNode(node);
	for (let depth = 0; current && depth < MAX_LAYOUT_WALK_DEPTH; depth += 1) {
		chain.push(current);
		current = asLayoutNode(current.parent);
	}
	for (const [position, ancestor] of chain.entries()) {
		if (position === 0) continue;
		if (ancestor.primaryAxis !== "row") continue;
		const rowWidth = layoutSize(ancestor.width);
		if (!rowWidth) continue;
		const children = layoutChildren(ancestor);
		if (children.length < 2) continue;
		const mine = chain[position - 1];
		if (!mine || !children.includes(mine)) continue;
		const availableChars = rowWidth - PROMPT_LABEL_RESERVED_CHARS;
		if (availableChars < 1) continue;
		return { availableChars };
	}
	return {};
}

/** The status line's pool and rendering, separated from the mounted node. */
type QuotaStatusController = {
	lines(
		screen: QuotaStatusScreen,
		options: PromptStatusOptions,
		layout: { availableChars?: number; reservedChars: number; maxRows: number },
	): string[];
	tone(screen: QuotaStatusScreen): QuotaPromptTone;
	dispose(): void;
};

function toQuotaOverviewOptions(
	options: PromptStatusOptions,
	now: number,
): QuotaOverviewOptions {
	// Spelled out rather than spread: `QuotaStatusConfig` calls the free/used
	// wording `quotaDisplay` and its own screen list `screens`, while
	// `QuotaOverviewOptions.mode` IS the wording - spreading one over the other
	// silently renders every percentage as headroom.
	return {
		mode: options.quotaDisplay,
		layout: options.quotaStatus.layout,
		names: options.quotaStatus.accountNames,
		order: options.quotaStatus.order,
		multipliers: options.quotaStatus.multipliers,
		allotment: options.quotaStatus.allotment,
		resetTimes: options.quotaStatus.resetTimes,
		resetCredits: options.quotaStatus.resetCredits,
		recovery: options.quotaStatus.recovery,
		maskEmail: options.maskEmail,
		now,
	};
}

/** The compact total and supplemental modes all read the same pool. */
function createQuotaController(api: TuiPluginApi, solid: SolidRuntime): QuotaStatusController {
	const [state, setState] = solid.createSignal<QuotaOverviewState>({ type: "loading" });
	let disposed = false;
	let polling = false;
	let currentPath: string | undefined;
	let fetched: { path: string; snapshot: TuiQuotaOverviewSnapshot } | undefined;
	const update = (refresh: boolean): void => {
		if (!refresh && polling) return;
		if (!refresh) polling = true;
		let attemptedPath: string | undefined;
		void withTuiQuotaStorage(api, async () => {
			const path = getTuiQuotaOverviewCachePath(dirname(getStoragePath()));
			attemptedPath = path;
			const changed = path !== currentPath;
			if (changed) {
				currentPath = path;
				setState({ type: "loading" });
			}
			const pool = await loadAccounts();
			if (disposed || path !== currentPath) return;
			if (!pool?.accounts.length) {
				fetched = undefined;
				setState({ type: "missing" });
				return;
			}
			const fetchPool = refresh || changed;
			const cached = fetchPool ? await refreshQuotaOverview(path, pool) : await readTuiQuotaOverviewSnapshot(path);
			if (disposed || path !== currentPath) return;
			if (fetchPool && cached) fetched = { path, snapshot: cached };
			const fallback = fetched?.path === path ? fetched.snapshot : undefined;
			const snapshot = combineTuiQuotaOverviewReads(cached, fallback);
			if (snapshot) setState({ type: "ready", snapshot: selectTuiQuotaPoolRows(snapshot, pool) });
			else if (fetchPool) setState({ type: "unavailable" });
		}).catch(() => {
			if (!disposed && attemptedPath === currentPath && refresh) setState({ type: "unavailable" });
		}).finally(() => { if (!refresh) polling = false; });
	};
	let refreshTimeout: ReturnType<typeof setTimeout> | undefined;
	const scheduleRefresh = (event: Event): void => {
		if (!shouldRefreshQuotaForEvent(event)) return;
		if (refreshTimeout) clearTimeout(refreshTimeout);
		refreshTimeout = setTimeout(() => {
			refreshTimeout = undefined;
			update(false);
		}, EVENT_REFRESH_DEBOUNCE_MS);
	};

	update(true);
	const interval = setInterval(() => update(true), REFRESH_INTERVAL_MS);
	const cacheInterval = setInterval(() => update(false), CACHE_POLL_INTERVAL_MS);
	const disposers = [
		api.event.on("message.updated", scheduleRefresh),
		api.event.on("message.part.updated", scheduleRefresh),
		api.event.on("session.idle", scheduleRefresh),
		api.event.on("session.status", scheduleRefresh),
		api.event.on("session.error", scheduleRefresh),
	];
	return {
		lines(screen, options, layout) {
			const current = state();
			const now = Date.now();
			if (screen === "active") {
				const text = formatPromptStatusText({
					quota: current.type === "ready" ? toTuiQuotaTotal(current.snapshot, now) : current,
					width: api.renderer.width,
					availableChars: layout.availableChars,
					reservedChars: layout.reservedChars,
					quotaDisplay: options.quotaDisplay,
					glyphMode: options.glyphMode,
				});
				return text ? [text] : [];
			}
			if (current.type !== "ready") {
				return screen === "overview" && current.type !== "loading" ? ["limits ?"] : [];
			}
			const render = screen === "resets" ? formatQuotaResetsStatusLines
				: screen === "credits" ? formatQuotaCreditsStatusLines : formatQuotaOverviewStatusLines;
			return render({
				accounts: toQuotaOverviewAccounts(current.snapshot),
				options: toQuotaOverviewOptions(options, now),
				resetsMinUsedPercent: options.quotaStatus.resetsMinUsedPercent,
				width: api.renderer.width,
				availableChars: layout.availableChars,
				reservedChars: layout.reservedChars,
				maxRows: layout.maxRows,
			});
		},
		tone(screen) {
			const current = state();
			const now = Date.now();
			if (screen === "active") return resolveQuotaPromptTone(current.type === "ready" ? toTuiQuotaTotal(current.snapshot, now) : current);
			if (current.type !== "ready") return current.type === "loading" ? "unknown" : "warning";
			const stale = !isFreshTuiQuotaSnapshot(current.snapshot, now);
			// A visible reset or credit screen is a warning; the pool tone here is
			// normally danger and doesn't say anything actionable.
			if (screen === "resets" || screen === "credits") return stale ? "stale" : "warning";
			return resolveQuotaOverviewTone(toQuotaOverviewAccounts(current.snapshot), stale);
		},
		dispose() {
			disposed = true;
			clearInterval(interval);
			clearInterval(cacheInterval);
			if (refreshTimeout) clearTimeout(refreshTimeout);
			for (const dispose of disposers) dispose();
		},
	};
}

/**
 * Whether the account pool is worth naming for the model in front of the user.
 *
 * Unknown counts as yes. A line the user asked for should not disappear
 * because a fresh session has no message to read a provider off yet, and being
 * told about a pool one model does not draw from is a smaller wrong than being
 * told nothing while it runs out.
 */
export function showsQuotaForSession(params: {
	audience: QuotaStatusAudience;
	providerID: string | undefined;
}): boolean {
	if (params.audience === "always") return true;
	return !params.providerID || params.providerID === PROVIDER_ID;
}

export { withStatusPrefix };

function getString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: undefined;
}

/**
 * The provider actually serving this session, newest statement first.
 *
 * A message records what ran, which is the only reliable answer once a session
 * has moved off the configured default; the configured model is the fallback
 * for a session that has not run anything yet.
 */
function resolveSessionProviderId(
	api: TuiPluginApi,
	sessionID: string | undefined,
): string | undefined {
	if (sessionID) {
		try {
			const messages = api.state.session.messages(sessionID);
			for (let position = messages.length - 1; position >= 0; position -= 1) {
				const message = messages[position];
				if (message?.role !== "assistant") continue;
				const providerID = getString(message.providerID);
				if (providerID) return providerID;
			}
		} catch {
			// The session may not be in the store yet; fall through to config.
		}
	}
	const configured = getString(api.state.config.model);
	if (!configured) return undefined;
	const slashIndex = configured.indexOf("/");
	return slashIndex > 0 ? configured.slice(0, slashIndex) : undefined;
}

/**
 * The status-line node, which outlives any change to how it is configured.
 *
 * Screen preferences can change without re-registering the slot.
 */
function createPromptStatus(
	api: TuiPluginApi,
	solid: SolidRuntime,
	initialOptions: PromptStatusOptions,
	sessionID: string | undefined,
): JSX.Element {
	const [options, setOptions] = solid.createSignal(initialOptions);
	const [metrics, setMetrics] = solid.createSignal<StatusSlotMetrics>({});
	const [rotation, setRotation] = solid.createSignal(0);
	const [minute, setMinute] = solid.createSignal(0);
	const clockInterval = setInterval(() => {
		setMinute((tick) => tick + 1);
	}, 60_000);
	const controller = createQuotaController(api, solid);
	let controllerScreens = initialOptions.quotaStatus.screens;
	let rotationInterval: ReturnType<typeof setInterval> | undefined;

	const node = solid.createElement("text");
	let restoreSlotShrink: (() => void) | undefined;

	const restartRotation = (screens: readonly QuotaStatusScreen[]): void => {
		if (rotationInterval) clearInterval(rotationInterval);
		rotationInterval = undefined;
		if (screens.length < 2) return;
		rotationInterval = setInterval(() => {
			setRotation((tick) => tick + 1);
		}, options().quotaStatus.rotateMs);
	};
	restartRotation(controllerScreens);

	const remeasure = (): void => {
		const status = options().quotaStatus;
		if (status.layout === "total" || status.recovery === "all") {
			restoreSlotShrink ??= protectQuotaStatusSlot(node);
		} else if (restoreSlotShrink) {
			restoreSlotShrink();
			restoreSlotShrink = undefined;
		}
		const next = measureStatusSlot(node);
		if (next.availableChars === metrics().availableChars) return;
		setMetrics(next);
	};
	const measureInterval = setInterval(remeasure, LAYOUT_MEASURE_INTERVAL_MS);

	const configInterval = setInterval(() => {
		const next = readPromptStatusOptions();
		if (samePromptStatusOptions(options(), next)) return;
		const nextScreens = next.quotaStatus.screens;
		const screensChanged =
			nextScreens.length !== controllerScreens.length ||
			nextScreens.some((screen, position) => screen !== controllerScreens[position]);
		if (screensChanged) {
			controllerScreens = nextScreens;
			setRotation(0);
		}
		setOptions(next);
		restartRotation(nextScreens);
	}, CONFIG_POLL_INTERVAL_MS);

	solid.onCleanup(() => {
		clearInterval(configInterval);
		clearInterval(measureInterval);
		clearInterval(clockInterval);
		restoreSlotShrink?.();
		if (rotationInterval) clearInterval(rotationInterval);
		controller.dispose();
	});

	/**
	 * The screen on show right now, picked from the ones that have something to
	 * say. A screen with nothing to render is skipped rather than shown blank,
	 * which is what lets `resets` sit in the rotation permanently and only
	 * appear on the day it matters.
	 */
	const current = (): { screen: QuotaStatusScreen; lines: string[] } | undefined => {
		const currentOptions = options();
		if (
			!showsQuotaForSession({
				audience: currentOptions.quotaStatus.showFor,
				providerID: resolveSessionProviderId(api, sessionID),
			})
		) {
			return undefined;
		}
		// `resets in 2m` counts down against the clock, so an idle line still has to re-render.
		minute();
		const prefix = currentOptions.quotaStatus.prefix;
		const layout = {
			availableChars: metrics().availableChars,
			reservedChars: displayWidth(prefix),
			maxRows: currentOptions.quotaStatus.rows,
		};
		const rendered: Array<{ screen: QuotaStatusScreen; lines: string[] }> = [];
		for (const screen of currentOptions.quotaStatus.screens) {
			const lines = controller.lines(screen, currentOptions, layout);
			if (lines.length > 0) rendered.push({ screen, lines: withStatusPrefix(lines, prefix) });
		}
		if (rendered.length === 0) return undefined;
		return rendered[Math.abs(rotation()) % rendered.length];
	};

	solid.spread(
		node,
		{
			get content() {
				// A newline is how one text node becomes two rows: the renderer
				// measures the content it was given, so the node grows to match
				// instead of the slot having to add and remove child nodes.
				return current()?.lines.join("\n") ?? "";
			},
			get fg() {
				const screen = current()?.screen;
				const tone = screen ? controller.tone(screen) : "unknown";
				if (tone === "danger") return api.theme.current.error;
				if (tone === "warning" || tone === "stale") {
					return api.theme.current.warning;
				}
				if (tone === "normal") return api.theme.current.success;
				return api.theme.current.textMuted;
			},
			// The host centres this slot against a model label that wraps to two
			// rows on a narrow terminal, which put a one-row line on the bottom
			// row and left the top one empty. Reading starts at the top.
			alignSelf: "flex-start",
			selectable: false,
			truncate: true,
			wrapMode: "none",
		},
		false,
	);
	return node;
}

function showQuotaDetails(api: TuiPluginApi): void {
	// Read at open time, not at startup: the dialog is one keystroke away from
	// the line it explains, and the two disagreeing about `used` vs `free`
	// after an edit would be worse than either being stale alone.
	const options = readPromptStatusOptions();
	const route = api.route.current;
	const params = "params" in route ? route.params : undefined;
	const sessionID = route.name === "session" && typeof params?.sessionID === "string" ? params.sessionID : undefined;
	void refreshQuotaStatusInner(api, sessionID).then(
		(status) => {
			api.ui.dialog.replace(() =>
				api.ui.DialogAlert({
					title: "Codex quota",
					message: formatQuotaDetailsText(status, Date.now(), {
						maskEmail: options.maskEmail && options.maskEmailInQuotaDetails,
						quotaDisplay: options.quotaDisplay,
					}),
					onConfirm: () => api.ui.dialog.clear(),
				}),
			);
		},
		() => {
			api.ui.dialog.replace(() =>
				api.ui.DialogAlert({
					title: "Codex quota",
					message: formatQuotaDetailsText({ type: "unavailable" }),
					onConfirm: () => api.ui.dialog.clear(),
				}),
			);
		},
	);
}

const module: TuiPluginModule = {
	id: "oc-codex-multi-auth.status",
	async tui(api) {
		const promptOptions = readPromptStatusOptions();
		const [{ createElement, spread }, { createSignal, onCleanup }] =
			await Promise.all([import("@opentui/solid"), import("solid-js")]);
		const solid: SolidRuntime = {
			createElement,
			spread,
			createSignal,
			onCleanup,
		};

		// `slots.register` returns the slot plugin's registry id and `TuiSlots`
		// exposes no `unregister` counterpart for it; the registry's teardown
		// channel is the plugin's own `dispose` hook (invoked on unregister and
		// registry clear). The flag stops a registration that outlives this
		// plugin from rendering into — and polling — a disposed api.
		let statusSlotDisposed = false;
		api.slots.register({
			slots: {
				session_prompt_right: (_ctx, props) =>
					statusSlotDisposed
						? null
						: createPromptStatus(api, solid, promptOptions, props.session_id),
			},
			dispose: () => {
				statusSlotDisposed = true;
			},
		});
		api.lifecycle.onDispose(() => {
			statusSlotDisposed = true;
		});
		const disposeCommand = api.command?.register(() => [
			{
				title: "Codex quota details",
				value: "codex.quota.details",
				description:
					"Show active account usage, reset times, source, and last refresh.",
				category: "Codex",
				onSelect: () => showQuotaDetails(api),
			},
		]);
		if (disposeCommand) api.lifecycle.onDispose(disposeCommand);
	},
};

export default {
	...module,
	/** V2 loads terminal status through CLI slots rather than V1 prompt hooks. */
	async setup(context: import("@opencode/plugin/tui").Plugin.Context) {
		const { setupV2Tui } = await import("./opencode-v2-tui.js");
		return setupV2Tui(context);
	},
};
