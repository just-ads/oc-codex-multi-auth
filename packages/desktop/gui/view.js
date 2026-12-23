const ui = require("@opencode/ui");

// Rune's chrome tokens match Electron's --v2-text-text-base and --v2-text-text-muted.
const textColor = "text-chrome";
const mutedColor = "text-muted";
const muted = Object.freeze({ size: 11, color: mutedColor });
const card = Object.freeze({ w: "full", gap: 6, pad: 10, radius: 8, border: "border-weak" });
const line = Object.freeze({ w: "full", align: "center", justify: "between", gap: 6, wrap: true });

function compareDates(left, right) {
	if (left === right) return 0;
	if (left === null) return 1;
	if (right === null) return -1;
	return left - right;
}

function compareAccounts(left, right) {
	if ((left.isDelinquent === true) !== (right.isDelinquent === true)) return left.isDelinquent ? -1 : 1;
	const grace = left.isDelinquent ? compareDates(left.gracePeriodEndAt, right.gracePeriodEndAt) : 0;
	return grace || compareDates(left.subscriptionEndAt, right.subscriptionEndAt) || left.index - right.index;
}

function poolTotals(data) {
	const accounts = data?.accounts.filter((row) => row.enabled) ?? [];
	// Older servers omit planWeight. Keep their equal-weight average without claiming a multiplier.
	const weighted = data && accounts.every((row) => row.planWeight !== undefined);
	function remaining(window) {
		let sum = 0;
		let weight = 0;
		for (const row of accounts) {
			const value = row[window].remainingPercent;
			if (value === null) continue;
			const ratio = weighted ? row.planWeight : 1;
			sum += value * ratio;
			weight += ratio;
		}
		return weight ? sum / weight : null;
	}
	return {
		multiplier: weighted ? accounts.reduce((sum, row) => sum + row.planWeight, 0) : null,
		fiveHour: remaining("fiveHour"), weekly: remaining("weekly"),
	};
}

function percent(value) {
	return value === null ? "–" : `${Math.round(value)}%`;
}

function header(view, state, I18n, compact, open) {
	const { fiveHour, weekly, multiplier } = poolTotals(state.data);
	const description = I18n.T("header.description", { fiveHour: percent(fiveHour), weekly: percent(weekly) });
	const label = multiplier === null ? description : `${multiplier}x · ${description}`;
	const metric = { size: 13, lineHeight: 20, tracking: -0.04, tabular: true, color: mutedColor };
	function ring(key, value) {
		return ui.row({ align: "center", gap: 4 }, [
			ui.progressCircle({ size: 12, percentage: value ?? 0 }),
			ui.text(`${I18n.T(key)} ${percent(value)}`, metric),
		]);
	}
	const items = [];
	if (multiplier !== null) items.push(ui.text(`${multiplier}x`, metric));
	items.push(ring("window.fiveHourShort", fiveHour), ring(compact ? "window.weeklyCompact" : "window.weeklyShort", weekly));
	return ui.row({
		role: "button", label, help: label, focusable: true, onPress: view.Handler(open),
		align: "center", gap: 8, px: 6, py: 4, radius: 6, cursor: "pointer", selected: state.panel,
		hover: "surface-hover",
	}, items);
}

function panel(view, state, I18n, quota, accountsOpen) {
	const t = (key, args) => I18n.T(key, args);
	const date = (value) => I18n.Date(value, "monthDayTime");
	const subscriptionDate = (value) => value === null ? t("unknown") : I18n.Date(value, "monthDayYearTime");
	const blocked = !!(state.manual || state.mutating);
	const busy = blocked || !!state.automatic;
	const data = state.data;
	const totals = poolTotals(data);

	function button(text, disabled, run, help) {
		return ui.button({ text, help, label: help ?? text, variant: "ghost", size: "small", disabled,
			onPress: view.Handler(() => {
				if (!disabled && quota.live(state)) return run();
			}),
		});
	}

	function windowRow(key, row) {
		const value = row ? row[key].remainingPercent : totals[key];
		const resetAt = row?.[key].resetAt;
		const cells = [
			ui.text(t(`window.${key}`), { w: 50, size: 12, color: mutedColor }),
			ui.text(percent(value), { w: 38, size: 12, color: textColor, textAlign: "end", tabular: true }),
			ui.box({ grow: 1, h: 3, radius: 2, fill: "surface-4" }, value === null ? [] : [
				ui.box({ w: `${value}%`, h: 3, radius: 2, fill: mutedColor }),
			]),
		];
		if (row) cells.push(ui.text(resetAt === null ? "–" : date(resetAt), muted));
		return ui.row(line, cells);
	}

	function subscription(row) {
		const key = row.accountTarget ?? row.index;
		const expanded = state.expanded.has(key);
		const summary = [t("subscription")];
		if (row.isDelinquent) summary.push(t("subscription.overdue"));
		const end = row.isDelinquent ? row.gracePeriodEndAt : row.subscriptionEndAt;
		if (end !== null) summary.push(subscriptionDate(end));
		const nodes = [ui.row({ role: "button", label: summary.join(" · "), cursor: "pointer", focusable: true,
			align: "center", gap: 4, py: 3, onPress: view.Handler(() => {
				if (!quota.live(state)) return;
				if (expanded) state.expanded.delete(key);
				else state.expanded.add(key);
				quota.changed.Fire();
			}),
		}, [
			ui.text(expanded ? "▾" : "▸", muted),
			ui.text(summary.join(" · "), { size: 11, grow: 1, wrap: true, color: row.isDelinquent ? "status-warning" : mutedColor }),
		])];
		if (expanded) {
			const field = (name, value, style = muted) => ui.row(line, [ui.text(t(name), muted), ui.text(value, style)]);
			nodes.push(
				field("subscription.overdue", t(row.isDelinquent === null ? "unknown" : row.isDelinquent ? "yes" : "no"),
					row.isDelinquent ? { size: 11, color: "status-warning", weight: "semibold" } : muted),
				field("subscription.ends", subscriptionDate(row.subscriptionEndAt)),
				field("subscription.graceEnds", subscriptionDate(row.gracePeriodEndAt)),
			);
		}
		return ui.col({ gap: 3 }, nodes);
	}

	function accountCard(row) {
		const { index, accountTarget, enabled } = row;
		const refreshing = state.refreshing === row;
		const toggle = state.toggle?.target === accountTarget ? state.toggle.action : undefined;
		const action = enabled ? "disable" : "enable";
		const actionLabel = toggle === "enable" ? "account.enabling" : toggle === "disable" ? "account.disabling" : `account.${action}`;
		const mutate = (name) => quota.mutate(state, row, name);
		const heading = [ui.text(row.displayName ?? t("account", { index }), {
			size: 12, color: textColor, weight: "medium", grow: 1, wrap: true,
			help: row.updatedAt === null ? undefined : t("account.updatedAt", { date: date(row.updatedAt) }),
		})];
		if (!enabled) heading.push(ui.text(t("account.disabled"), muted));
		if (row.planType) heading.push(ui.text(row.planType, muted));
		const content = [ui.row(line, heading)];
		const actions = [];
		const errors = row.refreshErrors;
		if (!refreshing && (errors?.quota || errors?.subscription)) {
			content.push(ui.text(t("account.refreshFailed"), { role: "status", size: 11, color: textColor, weight: "semibold" }));
			for (const key of ["quota", "subscription"]) {
				if (errors[key]) content.push(ui.text(t(`account.${key}RefreshError`, {
					reason: t(`refreshError.${errors[key]}`),
				}), { size: 11, color: textColor }));
			}
		}
		if (enabled && (refreshing || errors?.quota || errors?.subscription)) {
			actions.push(button(t(refreshing ? "account.refreshing" : "refresh"), blocked || !accountTarget,
				() => quota.refresh(state, true, row), t("account.refreshTitle", { index })));
		}
		actions.push(button(t(actionLabel), busy || !accountTarget, () => mutate(action)),
			button(t("account.delete"), busy || !accountTarget, () => mutate("remove")));
		content.push(windowRow("fiveHour", row), windowRow("weekly", row),
			ui.row(line, [
				ui.row({ align: "center", gap: 4 }, [
					ui.text(t("reset.cards"), { size: 12, color: mutedColor }),
					ui.text(row.resetCredits ?? "–", { size: 12, color: textColor, weight: "medium", tabular: true }),
				]),
				button(t("reset"), busy || !enabled || !row.resetCredits || !row.resetTarget, () => mutate("reset"), t("reset.buttonTitle")),
			]),
			ui.divider(), subscription(row), ui.row({ justify: "end", gap: 6, wrap: true }, actions));
		return ui.col({ ...card, role: "listitem", key: `account-${index}` }, content);
	}

	const nodes = [ui.col(card, [
		ui.row(line, [
			ui.text(t("total"), { role: "heading", size: 13, color: textColor, weight: "medium" }),
			button(t("refresh"), blocked, () => quota.refresh(state, true), t("refresh.title")),
		]),
		windowRow("fiveHour"), windowRow("weekly"),
	])];
	if (state.notice) nodes.push(ui.text(t(state.notice.key, { index: state.notice.index }), { role: "status", size: 12, color: mutedColor }));
	if (busy) nodes.push(ui.text(t("updating"), { ...muted, role: "status" }));
	if (state.failed) nodes.push(ui.text(t("quota.failed"), { role: "alert", size: 12, color: mutedColor }));
	if (data?.stale) nodes.push(ui.text(t("quota.stale"), muted));
	const open = accountsOpen.Get();
	const label = data ? t("accounts.count", { count: data.accounts.length }) : t("accounts");
	nodes.push(button(`${open ? "▾" : "▸"} ${label}`, false, () => accountsOpen.Set(!open), label));
	if (data?.accounts.length === 0) nodes.push(ui.text(t("accounts.empty"), muted));
	else if (open && data) nodes.push(ui.col({ role: "list", gap: 8 }, [...data.accounts].sort(compareAccounts).map(accountCard)));
	return ui.col({ role: "region", label: t("quota"), w: "full", h: "full", pad: 12, gap: 10, scrollY: true }, nodes);
}

module.exports = { header, panel };
