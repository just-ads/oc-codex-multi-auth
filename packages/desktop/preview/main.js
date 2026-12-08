import { createEffect, createSignal } from "solid-js";
import { render } from "solid-js/web";
import plugin from "../gui.tsx";
import { Panel, Slot } from "./mock-host.js";

const [visible, setVisible] = createSignal(true);
const [compact, setCompact] = createSignal(false);
const [locale, setLocale] = createSignal("zh-CN");
const narrow = window.matchMedia("(max-width: 540px)");
setCompact(narrow.matches);
narrow.addEventListener("change", (event) => setCompact(event.matches));

const fiveHourReset = new Date(2026, 11, 2, 16, 30).getTime();
const weeklyReset = new Date(2026, 11, 6, 9, 0).getTime();
const fixtures = [
	[true, 72, 38], [true, 93, 61], [false, null, null], [true, 15, 8], [true, 100, 93],
	[true, 0, 24], [true, 67, null], [true, 46, 32], [true, 81, 76], [true, 29, 54],
	[true, 55, 70, "untaxed.surfers7l+1984@icloud.com"],
];
const resetCards = [[28, 5, 16], [], null, [9], [], [20, 10], [], [12], [], [18], []];
const REFRESH_DELAY_MS = 900;
const refreshErrorsByAccount = new Map([[2, { quota: "timeout" }], [4, { subscription: "network" }]]);
const resetAccounts = new Set();
const removedAccounts = new Set();
const enabledOverrides = new Map();
const refreshCounts = new Map();

function visibleAccounts() {
	return fixtures.map((entry, i) => ({ id: i + 1, entry })).filter(({ id }) => !removedAccounts.has(id));
}

function account(index, id, enabled, fiveHour, weekly, displayName = id === 1 ? "工作账号" : `codex-${id}@example.com`) {
	const cards = resetCards[id - 1];
	const wasReset = resetAccounts.has(id);
	enabled = enabledOverrides.get(id) ?? enabled;
	const refreshErrors = enabled ? refreshErrorsByAccount.get(id) : undefined;
	const quotaUpdates = refreshCounts.get(id) ?? 0;
	return {
		index, enabled, active: enabled && index === 1,
		displayName,
		fiveHour: { remainingPercent: wasReset ? 100 : fiveHour === null ? null : Math.max(0, fiveHour - quotaUpdates), resetAt: fiveHour === null ? null : fiveHourReset },
		weekly: { remainingPercent: wasReset ? 100 : weekly, resetAt: weekly === null ? null : weeklyReset },
		updatedAt: enabled ? new Date(2026, 11, 2, 14, 8 + quotaUpdates).getTime() : null,
		refreshErrors,
		isDelinquent: enabled ? index === 2 : null,
		subscriptionEndAt: enabled ? new Date(2026, 11, index === 2 ? 5 : 28, 16, 30).getTime() : null,
		gracePeriodEndAt: index === 2 ? new Date(2026, 11, 12, 16, 30).getTime() : null,
		planType: id % 2 === 0 ? "pro" : "plus",
		resetCredits: cards === null ? null : cards.length,
		resetTarget: enabled ? `preview-account-${id}` : null,
		accountTarget: `preview-account-${id}`,
	};
}

const session = {
	location: {},
	server: { client: { rpc: () => ({
		async quota({ refresh, automatic, account: selection }) {
			if (refresh) await new Promise((resolve) => setTimeout(resolve, REFRESH_DELAY_MS));
			const rows = visibleAccounts();
			const selected = selection && rows[selection.index - 1];
			const refreshTargetStale = selection && (!selected || selection.target !== `preview-account-${selected.id}`);
			if (refresh && !automatic && !refreshTargetStale) {
				for (const { id, entry } of selected ? [selected] : rows) {
					if (!(enabledOverrides.get(id) ?? entry[0])) continue;
					if (selected) refreshErrorsByAccount.delete(id);
					if (!refreshErrorsByAccount.get(id)?.quota) refreshCounts.set(id, ((refreshCounts.get(id) ?? 0) + 1) % 4);
				}
			}
			return { accounts: rows.map(({ id, entry }, index) => account(index + 1, id, ...entry)), stale: false,
				...(refreshTargetStale && { refreshTargetStale: true }) };
		},
		async redeemResetCredit({ index, target, confirm }) {
			const id = visibleAccounts()[index - 1]?.id;
			if (!id || confirm !== true || target !== `preview-account-${id}`) return { outcome: "unavailable" };
			const cards = resetCards[id - 1];
			if (!cards?.length) return { outcome: "unavailable" };
			cards.splice(cards.indexOf(Math.min(...cards)), 1);
			resetAccounts.add(id);
			return { outcome: "redeemed" };
		},
		async updateAccount({ index, target, action, confirm }) {
			const id = visibleAccounts()[index - 1]?.id;
			if (!id || target !== `preview-account-${id}` || (action === "remove" && confirm !== true)) return { outcome: "stale" };
			if (action === "remove") removedAccounts.add(id);
			else {
				await new Promise((resolve) => setTimeout(resolve, REFRESH_DELAY_MS));
				enabledOverrides.set(id, action === "enable");
			}
			return { outcome: "updated" };
		},
	}) } },
};

plugin.setup({
	id: "preview",
	locale: { locale },
	t: (key) => plugin.i18n?.[locale()]?.[key] ?? plugin.i18n?.en?.[key] ?? key,
	dialogs: { async confirm({ title, description }) { return window.confirm(`${title}\n\n${description}`); } },
	layout: { state: () => visible() ? "visible" : "hidden", open: () => setVisible(true) },
	add(kind, extension) {
		if (kind === Slot) {
			render(() => extension.render({ session, active: true, get compact() { return compact(); } }), document.getElementById("slot"));
		}
		if (kind === Panel) render(() => extension.render({ session }), document.getElementById("panel"));
	},
});

const side = document.getElementById("side");
createEffect(() => { side.hidden = !visible(); });
document.getElementById("close").addEventListener("click", () => setVisible(false));
const language = document.getElementById("language");
language.addEventListener("change", () => setLocale(language.value));
createEffect(() => {
	const current = locale();
	document.getElementById("slot").lang = current;
	document.getElementById("panel").lang = current;
});
const theme = document.getElementById("theme");
theme.addEventListener("click", () => {
	const light = document.documentElement.classList.toggle("light");
	theme.textContent = light ? "深色" : "浅色";
});
