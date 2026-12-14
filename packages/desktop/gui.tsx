import { Panel, Plugin, Slot, type MountedSession, type PanelTab } from "@opencode/plugin/gui";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { CodexQuotaRpc } from "@ads/oc-codex-multi-auth-core/quota-rpc";
import { i18n, type Translate } from "./gui-i18n.js";

const TAB = "quota";
const PANEL_REFRESH_INTERVAL = 20 * 60_000;
const PANEL_OPEN_THROTTLE = 5 * 60_000;
const quotaDateOptions: Intl.DateTimeFormatOptions = {
	month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
};

type AccountSelection = { index: number; target: string };

function requestQuota(session: MountedSession, location: NonNullable<MountedSession["location"]>,
	input: { refresh?: boolean; subscriptions?: boolean; automatic?: boolean; account?: AccountSelection }, signal: AbortSignal) {
	return session.server.client.rpc(CodexQuotaRpc).quota(input, { location, signal });
}

type Quota = Awaited<ReturnType<typeof requestQuota>>;
type Account = Quota["accounts"][number];

function compareDates(left: number | null, right: number | null) {
	if (left === right) return 0;
	if (left === null) return 1;
	if (right === null) return -1;
	return left - right;
}

function compareAccounts(left: Account, right: Account) {
	const leftDelinquent = left.isDelinquent === true;
	const rightDelinquent = right.isDelinquent === true;
	if (leftDelinquent !== rightDelinquent) return leftDelinquent ? -1 : 1;
	const graceOrder = leftDelinquent ? compareDates(left.gracePeriodEndAt, right.gracePeriodEndAt) : 0;
	return graceOrder || compareDates(left.subscriptionEndAt, right.subscriptionEndAt) || left.index - right.index;
}

const controls: JSX.CSSProperties = { display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" };
const muted = "var(--v2-text-text-muted, var(--text-weak))";
const text = "var(--v2-text-text-base, var(--text-base))";
const divider = "var(--v2-border-border-muted, var(--border-weak-base))";
const buttonStyle: JSX.CSSProperties = {
	appearance: "none", border: "none", background: "transparent", color: muted,
	"border-radius": "6px", padding: "4px 6px", cursor: "pointer", font: "inherit",
};

function totalRemainingPercent(accounts: Account[], window: "fiveHour" | "weekly") {
	let total = 0;
	let count = 0;
	for (const account of accounts) {
		const remaining = account[window].remainingPercent;
		if (remaining === null) continue;
		total += remaining;
		count++;
	}
	return count === 0 ? null : total / count;
}

function formatPercent(value: number | null | undefined) {
	return value === null || value === undefined ? "–" : `${Math.round(value)}%`;
}

function HeaderWindow(props: { label: string; percent?: number | null }) {
	return <span style={{ display: "inline-flex", "align-items": "center", gap: "4px" }}>
		<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
			<circle cx="6" cy="6" r="4.5" fill="none" stroke={divider} stroke-width="1.25" />
			<Show when={props.percent !== null && props.percent !== undefined}>
				<circle cx="6" cy="6" r="4.5" fill="none" stroke="currentColor" stroke-width="1.25"
					pathLength="100" stroke-dasharray={`${props.percent} 100`} transform="rotate(-90 6 6)" />
			</Show>
		</svg>
		<span>{props.label}</span><span>{formatPercent(props.percent)}</span>
	</span>;
}

function WindowRow(props: { label: string; value: Account["fiveHour"]; formatDate: (timestamp: number) => string }) {
	const percent = () => props.value.remainingPercent;
	const reset = () => props.value.resetAt;
	return <>
		<span>{props.label}</span>
		<span style={{ color: text, "text-align": "right", "font-variant-numeric": "tabular-nums" }}>{formatPercent(percent())}</span>
		<div aria-hidden="true" style={{ height: "3px", overflow: "hidden", background: divider, "border-radius": "2px" }}>
			<Show when={percent() !== null}>
				<div style={{ height: "100%", width: `${percent()}%`, background: muted, "border-radius": "inherit" }} />
			</Show>
		</div>
		<span style={{ "text-align": "right", "font-size": "11px" }}>
			<Show when={reset()} fallback="–">{(value) => <time dateTime={new Date(value()).toISOString()}>
				{props.formatDate(value())}
			</time>}</Show>
		</span>
	</>;
}

function Windows(props: { account: Account; t: Translate; formatDate: (timestamp: number) => string }) {
	return <div style={{ display: "grid", "grid-template-columns": "max-content 3em minmax(0, 1fr) max-content",
		"align-items": "center", gap: "4px 7px" }}>
		<WindowRow label={props.t("window.fiveHour")} value={props.account.fiveHour} formatDate={props.formatDate} />
		<WindowRow label={props.t("window.weekly")} value={props.account.weekly} formatDate={props.formatDate} />
	</div>;
}

function TotalQuotaRow(props: { label: string; window: "fiveHour" | "weekly"; accounts: Account[] }) {
	const remainingPercent = createMemo(() => totalRemainingPercent(props.accounts, props.window));
	return <>
		<span>{props.label}</span>
		<span style={{ color: text, "text-align": "right", "font-variant-numeric": "tabular-nums" }}>
			{formatPercent(remainingPercent())}
		</span>
		<div aria-hidden="true" style={{ height: "3px", overflow: "hidden", background: divider, "border-radius": "2px" }}>
			<Show when={remainingPercent() !== null}>
				<div style={{ height: "100%", width: `${remainingPercent()}%`, background: muted, "border-radius": "inherit" }} />
			</Show>
		</div>
	</>;
}

const accountActions = {
	reset: { title: "reset.title", description: "reset.description", confirm: "reset" },
	remove: { title: "account.deleteTitle", description: "account.deleteDescription", confirm: "account.delete" },
} as const;

type AccountAction = keyof typeof accountActions | "disable" | "enable";

async function signOutNative(client: MountedSession["server"]["client"], credentialID: string): Promise<"success" | "unavailable" | "uncertain"> {
	if (typeof client.credential?.remove !== "function") return "unavailable";
	try {
		await client.credential.remove({ credentialID });
		return "success";
	} catch {
		// The server may have received the DELETE even if the response did not arrive.
		return "uncertain";
	}
}

function ResetCredits(props: { account: Account; busy: boolean; run: () => void; t: Translate }) {
	const disabled = () => props.busy || !props.account.enabled || !props.account.resetCredits || !props.account.resetTarget;
	return <div style={{ ...controls, "justify-content": "space-between" }}>
		<span>{props.t("reset.cards")} <strong style={{ color: text, "font-weight": 500 }}>{props.account.resetCredits ?? "–"}</strong></span>
		<button type="button" title={props.t("reset.buttonTitle")} disabled={disabled()}
			style={{ ...buttonStyle, opacity: disabled() ? 0.5 : 1 }} onClick={props.run}>{props.t("reset")}</button>
	</div>;
}

function SubscriptionDate(props: { value: number | null; formatDate: (timestamp: number) => string; t: Translate }) {
	return <Show when={props.value === null ? undefined : { timestamp: props.value }} fallback={props.t("unknown")}>
		{(value) => <time dateTime={new Date(value().timestamp).toISOString()}>{props.formatDate(value().timestamp)}</time>}
	</Show>;
}

function Subscription(props: { account: Account; formatDate: (timestamp: number) => string; t: Translate }) {
	const summaryDate = () => {
		const { isDelinquent, gracePeriodEndAt, subscriptionEndAt } = props.account;
		const value = isDelinquent ? gracePeriodEndAt : subscriptionEndAt;
		return value === null ? undefined : { value };
	};
	return <details style={{ "padding-top": "5px", "border-top": `1px solid ${divider}`, "font-size": "11px" }}>
		<summary style={{ cursor: "pointer" }}>
			{props.t("subscription")}<Show when={props.account.isDelinquent}><span style={{ color: text }}> · {props.t("subscription.overdue")}</span></Show>
			<Show when={summaryDate()}>{(date) => <span>
				{" · "}<SubscriptionDate value={date().value} formatDate={props.formatDate} t={props.t} />
			</span>}</Show>
		</summary>
		<dl style={{ display: "grid", "grid-template-columns": "minmax(0, 1fr) auto", gap: "2px 8px", margin: "4px 0 0" }}>
			<dt>{props.t("subscription.overdue")}</dt>
			<dd style={{ margin: 0, "text-align": "right", color: props.account.isDelinquent ? text : muted,
				"font-weight": props.account.isDelinquent ? 600 : undefined }}>
				{props.t(props.account.isDelinquent === null ? "unknown" : props.account.isDelinquent ? "yes" : "no")}
			</dd>
			<dt>{props.t("subscription.ends")}</dt>
			<dd style={{ margin: 0, "text-align": "right" }}><SubscriptionDate value={props.account.subscriptionEndAt} formatDate={props.formatDate} t={props.t} /></dd>
			<dt>{props.t("subscription.graceEnds")}</dt>
			<dd style={{ margin: 0, "text-align": "right" }}><SubscriptionDate value={props.account.gracePeriodEndAt} formatDate={props.formatDate} t={props.t} /></dd>
		</dl>
	</details>;
}

function AccountRefreshErrors(props: { account: Account; pending: boolean; t: Translate }) {
	const quota = () => props.pending ? undefined : props.account.refreshErrors?.quota;
	const subscription = () => props.pending ? undefined : props.account.refreshErrors?.subscription;
	return <div aria-live="polite" style={{ position: quota() || subscription() ? undefined : "absolute" }}>
		<Show when={quota() || subscription()}>
			<div style={{ color: text, "font-size": "11px" }}>
				<strong>{props.t("account.refreshFailed")}</strong>
				<Show when={quota()}>{(reason) => <div>{props.t("account.quotaRefreshError", {
					reason: props.t(`refreshError.${reason()}`),
				})}</div>}</Show>
				<Show when={subscription()}>{(reason) => <div>{props.t("account.subscriptionRefreshError", {
					reason: props.t(`refreshError.${reason()}`),
				})}</div>}</Show>
			</div>
		</Show>
	</div>;
}

function RefreshButton(props: { disabled: boolean; onClick: () => void; t: Translate }) {
	return <button type="button" title={props.t("refresh.title")}
		style={{ ...buttonStyle, display: "inline-flex", "align-items": "center", gap: "4px",
			"font-size": "11px", opacity: props.disabled ? 0.5 : 1, cursor: props.disabled ? "default" : "pointer" }}
		disabled={props.disabled} onClick={props.onClick}>
		<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
			stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
			<path d="M13.25 3.5v3.25H10M13.1 6.7a5.25 5.25 0 1 0 .03 2.52" />
		</svg>
		{props.t("refresh")}
	</button>;
}

export default Plugin.define({
	i18n,
	setup(ctx) {
		const t: Translate = (key, params) => {
			const message = ctx.t(key);
			if (!params) return message;
			return Object.entries(params).reduce((result, [name, value]) => result.replaceAll(`{${name}}`, () => String(value)), message);
		};
		const dateFormat = createMemo(() => new Intl.DateTimeFormat(ctx.locale.locale(), quotaDateOptions));
		const subscriptionDateFormat = createMemo(() => new Intl.DateTimeFormat(ctx.locale.locale(), { ...quotaDateOptions, year: "numeric" }));
		const formatDate = (timestamp: number) => dateFormat().format(timestamp);
		const formatSubscriptionDate = (timestamp: number) => subscriptionDateFormat().format(timestamp);
		const key = `${ctx.id}:${TAB}`;
		const accountsOpenKey = `${key}:accounts-open`;
		const [accountsOpen, setAccountsOpen] = createSignal((() => {
			try {
				return localStorage.getItem(accountsOpenKey) !== "false";
			} catch {
				return true;
			}
		})());
		const saveAccountsOpen = (open: boolean) => {
			if (open === accountsOpen()) return;
			setAccountsOpen(open);
			try {
				localStorage.setItem(accountsOpenKey, String(open));
			} catch {
				// Keep the preference for this plugin instance if storage is unavailable.
			}
		};
		const tab: PanelTab = { id: TAB, get title() { return t("quota"); }, closable: "compact" };
		const readings = new WeakMap<MountedSession, ReturnType<typeof createSignal<Quota | undefined>>>();
		const panelOpenChecks = new Map<string, number>();
		const reading = (session: MountedSession) => {
			let state = readings.get(session);
			if (!state) {
				state = createSignal<Quota>();
				readings.set(session, state);
			}
			return state;
		};
		ctx.add(Slot, {
			at: "session.header",
			render(props) {
				const visible = () => ctx.layout.state(key, props.session) === "visible";
				const accounts = () => reading(props.session)[0]()?.accounts ?? [];
				const fiveHour = createMemo(() => totalRemainingPercent(accounts(), "fiveHour"));
				const weekly = createMemo(() => totalRemainingPercent(accounts(), "weekly"));
				createEffect(() => {
					const session = props.session;
					const location = session.location;
					if (!location || !props.active || visible()) return;
					const controller = new AbortController();
					let pending = false;
					const read = async () => {
						if (pending) return;
						pending = true;
						try {
							const quota = await requestQuota(session, location, {}, controller.signal);
							if (!controller.signal.aborted) reading(session)[1](quota);
						} catch {
							// Keep the last reading; the panel exposes refresh errors.
						} finally {
							pending = false;
						}
					};
					void read();
					const interval = setInterval(() => void read(), 30_000);
					onCleanup(() => { controller.abort(); clearInterval(interval); });
				});
				const label = () => t("header.description", { fiveHour: formatPercent(fiveHour()), weekly: formatPercent(weekly()) });
				return <button type="button" title={label()} aria-label={label()} aria-expanded={visible()}
					style={{ ...buttonStyle, display: "inline-flex", "align-items": "center", gap: "7px", "white-space": "nowrap",
						"font-size": "11px", "font-variant-numeric": "tabular-nums", background: visible() ? "var(--surface-base-hover)" : "transparent" }}
					onClick={() => ctx.layout.open(key, props.session)}>
					<HeaderWindow label={t("window.fiveHourShort")} percent={fiveHour()} />
					<HeaderWindow label={t(props.compact ? "window.weeklyCompact" : "window.weeklyShort")} percent={weekly()} />
				</button>;
			},
		});
		ctx.add(Panel, {
			id: TAB,
			region: "side",
			width: "narrow",
			list: ({ open }) => open.includes(TAB) ? [tab] : [],
			render(props) {
				const data = () => reading(props.session)[0]();
				const sortedAccounts = createMemo(() => new Map(
					[...(data()?.accounts ?? [])].sort(compareAccounts).map((account) => [account.accountTarget ?? account.index, account]),
				));
				const accountCountLabel = () => {
					const snapshot = data();
					return snapshot ? t("accounts.count", { count: snapshot.accounts.length }) : t("accounts");
				};
				const [loading, setLoading] = createSignal(false);
				const [pendingAccountRefresh, setPendingAccountRefresh] = createSignal<AccountSelection>();
				const [pendingAccountToggle, setPendingAccountToggle] = createSignal<{ target: string; action: "enable" | "disable" }>();
				const [refreshBlocked, setRefreshBlocked] = createSignal(false);
				const [failed, setFailed] = createSignal(false);
				const [accountNotice, setAccountNotice] = createSignal<Parameters<Translate>>();
				const showNotice = (...args: Parameters<Translate>) => { setAccountNotice(args); };
				const refreshDisabled = () => refreshBlocked() || !props.session.location;
				let refresh: (() => void) | undefined;
				let refreshAccount: ((account: Account) => void) | undefined;
				let mutate: ((account: Account, action: AccountAction) => Promise<void>) | undefined;
				let previous: MountedSession | undefined;
				createEffect(() => {
					const session = props.session;
					const location = session.location;
					if (session !== previous || !location) {
						previous = session;
						setFailed(false);
						setAccountNotice(undefined);
					}
					if (!location || ctx.layout.state(key, session) !== "visible") return;
					const [, setData] = reading(session);
					const controller = new AbortController();
					let automaticPending = false;
					let manualPending = false;
					let mutating = false;
					let requestVersion = 0;
					const load = async (manual: boolean, onOpen = false, account?: AccountSelection) => {
						if (mutating || manualPending || (automaticPending && (!manual || account))) return;
						if (onOpen) {
							const now = Date.now();
							for (const [key, timestamp] of panelOpenChecks) {
								if (now - timestamp >= PANEL_OPEN_THROTTLE) panelOpenChecks.delete(key);
							}
							const scopeKey = JSON.stringify([session.server.id, session.directory]);
							if (panelOpenChecks.has(scopeKey)) return;
							panelOpenChecks.set(scopeKey, now);
						}
						if (manual) {
							manualPending = true;
							setRefreshBlocked(true);
						} else automaticPending = true;
						if (account) setPendingAccountRefresh(account);
						const version = ++requestVersion;
						setLoading(true);
						setFailed(false);
						try {
							const latest = await requestQuota(session, location, {
								refresh: true, automatic: !manual, ...(account && { account }),
							}, controller.signal);
							if (!controller.signal.aborted && version === requestVersion) {
								setData(latest);
								if (latest.refreshTargetStale) showNotice("account.stale");
							}
						} catch {
							if (!controller.signal.aborted && version === requestVersion) setFailed(true);
						} finally {
							if (manual) manualPending = false;
							else automaticPending = false;
							if (!controller.signal.aborted) {
								if (account) setPendingAccountRefresh(undefined);
								setLoading(manualPending || automaticPending);
								setRefreshBlocked(manualPending);
							}
						}
					};
					refresh = () => { void load(true); };
					refreshAccount = (account) => {
						if (!account.enabled || !account.accountTarget || !account.refreshErrors || controller.signal.aborted) return;
						setAccountNotice(undefined);
						void load(true, false, { index: account.index, target: account.accountTarget });
					};
					mutate = async (account, action) => {
						const { index } = account;
						const target = action === "reset" ? account.resetTarget : account.accountTarget;
						if (automaticPending || manualPending || mutating || !target || controller.signal.aborted) return;
						mutating = true;
						setRefreshBlocked(true);
						let submitted = false;
						try {
							if (action === "reset" || action === "remove") {
								const dialog = accountActions[action];
								const confirmed = await ctx.dialogs.confirm({ title: t(dialog.title, { index }),
									description: t(dialog.description), confirm: t(dialog.confirm), danger: true });
								if (!confirmed || controller.signal.aborted) return;
							}
							submitted = true;
							setLoading(true);
							if (action === "enable" || action === "disable") setPendingAccountToggle({ target, action });
							setAccountNotice(undefined);
							const client = session.server.client;
							const rpc = client.rpc(CodexQuotaRpc);
							const options = { location, signal: controller.signal };
							const input = { index, target };
							if (action === "reset") {
								const { outcome } = await rpc.redeemResetCredit({ ...input, confirm: true }, options);
								if (controller.signal.aborted) return;
								showNotice(`reset.${outcome}`, { index });
								return;
							}
							if (action === "remove") {
								// Once submitted, both legs must finish on this client even if the panel closes.
								const { outcome, native } = await rpc.updateAccount({ ...input, action, confirm: true }, { location });
								if (outcome !== "updated") {
									if (!controller.signal.aborted) showNotice(`account.${outcome}`);
									return;
								}
								const signOut = native?.status === "matched"
									? signOutNative(client, native.credentialID)
									: Promise.resolve(native?.status ?? "unavailable");
								if (!controller.signal.aborted) {
									showNotice("account.removed", { index });
									// The pool has changed; do not wait for live quota requests to update its count.
									++requestVersion;
									try {
										const snapshot = await requestQuota(session, location, {}, controller.signal);
										if (!controller.signal.aborted) setData(snapshot);
									} catch {
										// The follow-up refresh below can still update the snapshot.
									}
								}
								const status = await signOut;
								if (!controller.signal.aborted) showNotice(`account.signOut.${status}`, { index });
								return;
							}
							const { outcome } = await rpc.updateAccount({ ...input, action }, options);
							if (controller.signal.aborted) return;
							if (outcome === "updated") {
								showNotice(action === "disable" ? "account.disabledNotice" : "account.enabledNotice", { index });
							} else showNotice(`account.${outcome}`);
						} catch {
							if (!controller.signal.aborted) showNotice(submitted ? "operation.uncertain" : "operation.dialogFailed");
						} finally {
							mutating = false;
							if (!controller.signal.aborted) {
								setRefreshBlocked(false);
								if (submitted) await load(false);
								if (!controller.signal.aborted) setPendingAccountToggle(undefined);
							}
						}
					};
					const loadOnOpen = async () => {
						try {
							const cached = await requestQuota(session, location, {}, controller.signal);
							if (!controller.signal.aborted && requestVersion === 0) setData(cached);
						} catch {
							// Cache errors do not prevent a live check.
						}
						if (!controller.signal.aborted && requestVersion === 0) await load(false, true);
					};
					void loadOnOpen();
					const interval = setInterval(() => void load(false), PANEL_REFRESH_INTERVAL);
					onCleanup(() => {
						controller.abort();
						clearInterval(interval);
						refresh = undefined;
						refreshAccount = undefined;
						mutate = undefined;
						setPendingAccountRefresh(undefined);
						setPendingAccountToggle(undefined);
						setLoading(false);
						setRefreshBlocked(false);
					});
				});
				return <section aria-label={t("quota")} aria-busy={loading()} tabIndex={0}
					style={{ height: "100%", "min-height": 0, "box-sizing": "border-box", "overflow-y": "auto",
						"overscroll-behavior-y": "contain", padding: "12px", display: "grid", "align-content": "start",
						gap: "10px", color: muted, "font-size": "12px" }}>
					<section aria-label={t("total")} style={{ display: "grid", gap: "5px", padding: "8px",
						border: `1px solid ${divider}`, "border-radius": "8px" }}>
						<header style={{ ...controls, "justify-content": "space-between" }}>
							<strong style={{ color: text, "font-weight": 500 }}>{t("total")}</strong>
							<RefreshButton disabled={refreshDisabled()} onClick={() => refresh?.()} t={t} />
						</header>
						<div style={{ display: "grid", "grid-template-columns": "max-content 3em minmax(0, 1fr)",
							"align-items": "center", gap: "4px 7px" }}>
							<TotalQuotaRow label={t("window.fiveHour")} window="fiveHour" accounts={data()?.accounts ?? []} />
							<TotalQuotaRow label={t("window.weekly")} window="weekly" accounts={data()?.accounts ?? []} />
						</div>
					</section>
					<details open={accountsOpen()} onToggle={(event) => saveAccountsOpen(event.currentTarget.open)}>
						<summary style={{ cursor: "pointer", "padding-bottom": "6px" }}>
							{accountCountLabel()}
						</summary>
					<ul style={{ display: "grid", gap: "8px", margin: 0, padding: 0, "list-style": "none" }}>
						<For each={[...sortedAccounts().keys()]}>{(key) => <Show when={sortedAccounts().get(key)}>{(account) => {
							const refreshing = () => {
								const pending = pendingAccountRefresh();
								return pending?.index === account().index && pending.target === account().accountTarget;
							};
							const toggling = () => {
								const pending = pendingAccountToggle();
								return pending?.target === account().accountTarget ? pending.action : undefined;
							};
							const toggleLabel = () => {
								const action = toggling();
								return t(action === "enable" ? "account.enabling" : action === "disable" ? "account.disabling"
									: account().enabled ? "account.disable" : "account.enable");
							};
							const updatedTitle = () => {
								const updatedAt = account().updatedAt;
								return updatedAt === null ? undefined : t("account.updatedAt", { date: formatDate(updatedAt) });
							};
							return <li style={{ display: "grid", gap: "5px", padding: "8px",
								border: `1px solid ${divider}`, "border-radius": "8px" }}>
								<div style={{ display: "grid", "grid-template-columns": "minmax(0, 1fr) auto", "align-items": "start", gap: "8px" }}>
									<div style={{ ...controls, "min-width": 0 }}>
										<span style={{ color: text, "font-weight": 500, "overflow-wrap": "anywhere" }} title={updatedTitle()}>
											{account().displayName ?? t("account", { index: account().index })}
										</span>
										<Show when={!account().enabled}>
											<span style={{ "font-size": "11px" }}>{t("account.disabled")}</span>
										</Show>
									</div>
									<Show when={account().planType}>{(plan) => <span style={{ "grid-column": "2", "font-size": "11px", "text-transform": "capitalize" }}>
										{plan()}
									</span>}</Show>
								</div>
								<AccountRefreshErrors account={account()} pending={refreshing()} t={t} />
								<Windows account={account()} t={t} formatDate={formatDate} />
								<ResetCredits account={account()} busy={loading()} run={() => void mutate?.(account(), "reset")} t={t} />
								<Subscription account={account()} t={t} formatDate={formatSubscriptionDate} />
								<div style={{ ...controls, "justify-content": "flex-end" }}>
									<Show when={account().enabled && (refreshing() || account().refreshErrors?.quota || account().refreshErrors?.subscription)}>
										<button type="button" style={buttonStyle} disabled={loading() || refreshDisabled() || !account().accountTarget}
											title={t("account.refreshTitle", { index: account().index })}
											aria-label={refreshing() ? t("account.refreshing") : t("account.refreshTitle", { index: account().index })}
											aria-busy={refreshing()}
											onClick={() => refreshAccount?.(account())}>{t(refreshing() ? "account.refreshing" : "refresh")}</button>
									</Show>
									<button type="button" style={buttonStyle} disabled={loading() || !account().accountTarget}
										aria-busy={toggling() !== undefined}
										onClick={() => void mutate?.(account(), account().enabled ? "disable" : "enable")}>
										{toggleLabel()}
									</button>
									<button type="button" style={buttonStyle} disabled={loading() || !account().accountTarget}
										onClick={() => void mutate?.(account(), "remove")}>{t("account.delete")}</button>
								</div>
							</li>;
						}}</Show>}</For>
					</ul>
					</details>
					<footer aria-live="polite">
						<Show when={accountNotice()}>{(message) => <div>{t(...message())}</div>}</Show>
						<Show when={loading()}>{t("updating")}{" "}</Show>
						<Show when={failed()}>{t("quota.failed")}{" "}</Show>
						<Show when={data()?.stale}>{t("quota.stale")}{" "}</Show>
						<Show when={data()?.accounts.length === 0}>
							{t("accounts.empty")}
						</Show>
					</footer>
				</section>;
			},
		});
	},
});
