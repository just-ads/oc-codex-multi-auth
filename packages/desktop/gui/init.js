const plugin = require("@opencode/plugin");
const { createQuota, TAB } = require("./quota.js");
const { header, panel } = require("./view.js");

module.exports = plugin.defineWindow((ctx) => {
	const Layout = ctx.GetService("Layout");
	const I18n = ctx.GetService("I18n");
	const accountsOpen = ctx.GetService("Store").Value("accounts-open", true);
	const quota = createQuota(ctx, Layout, I18n);
	const redraw = () => quota.changed.Fire();
	accountsOpen.Changed.Connect(redraw);

	ctx.AddSlot({
		id: "quota-header",
		at: "session.header",
		render(view, props) {
			const state = quota.observe(props, true);
			if (!state) return null;
			const version = `${state.serial}:${quota.changed.Version()}:${props.compact}`;
			return view.Memo("quota-header", version, () => header(view, state, I18n, props.compact, () => {
				if (quota.live(state)) Layout.OpenPanel(TAB, { sessionId: state.id });
			}));
		},
	});

	let registration;
	function registerPanel() {
		registration?.Withdraw();
		const title = I18n.T("quota");
		registration = ctx.AddPanel({
			id: TAB, title, width: 320, icon: "status",
			mobile: { title, order: 50, kind: "menu", icon: "status" },
			onFocus: redraw,
			onClose: quota.close,
			render(view, props) {
				const state = quota.observe(props, false);
				if (!state) return null;
				const version = `${state.serial}:${quota.changed.Version()}:${accountsOpen.Version()}`;
				return view.Memo("quota-panel", version, () => panel(view, state, I18n, quota, accountsOpen));
			},
		});
	}
	registerPanel();
	I18n.Changed.Connect(() => {
		registerPanel();
		redraw();
	});
});
