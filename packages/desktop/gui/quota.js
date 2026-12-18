const { client } = require("./rpc.js");

const TAB = "quota";
const HEADER_SECONDS = 30;
const PANEL_SECONDS = 20 * 60;
const OPEN_THROTTLE_MS = 5 * 60_000;

function sameSession(state, session) {
	return state && session && state.id === session.id && state.directory === session.directory &&
		state.server === session.serverId;
}

function createQuota(ctx, Layout, I18n) {
	const Sessions = ctx.GetService("Sessions");
	const Server = ctx.GetService("Server");
	const Dialog = ctx.GetService("Dialog");
	const System = ctx.GetService("System");
	const changed = ctx.CreateSignal();
	const checked = new Map();
	let serial = 0;
	let current;
	let timer;
	let disposed = false;

	function stop() {
		if (timer) task.cancel(timer);
		timer = undefined;
		current = undefined;
	}

	function live(state) {
		if (disposed || current !== state || state.closed || !sameSession(state, Sessions.Routed())) return false;
		return state.mobile ? Layout.Narrow() : state.panel === (Layout.PanelState(TAB, state.id) === "visible");
	}

	function notice(state, key, index) {
		if (!live(state)) return;
		state.notice = { key, index };
		changed.Fire();
	}

	async function cached(state) {
		const version = state.version;
		try {
			const data = await state.rpc.quota({});
			if (!live(state) || version !== state.version) return;
			state.data = data;
			changed.Fire();
		} catch {
			// Retain the last reading. A failed cache read must not prevent a live check.
			if (live(state) && state.panel && version === state.version) {
				state.failed = true;
				changed.Fire();
			}
		}
	}

	async function refresh(state, manual, row) {
		if (!state.panel || !live(state) || state.mutating || state.manual || (!manual && state.automatic)) return;
		const input = { refresh: true, automatic: !manual };
		if (row) {
			if (!row.enabled || !row.accountTarget || !row.refreshErrors || !state.data.accounts.includes(row)) return;
			input.account = { index: row.index, target: row.accountTarget };
			state.refreshing = row;
			state.notice = undefined;
		}
		// A manual refresh may supersede an in-flight automatic one, never the reverse.
		const version = ++state.version;
		const pending = manual ? "manual" : "automatic";
		state[pending] = true;
		state.failed = false;
		changed.Fire();
		try {
			const data = await state.rpc.quota(input);
			if (!live(state) || version !== state.version) return;
			state.data = data;
			if (data.refreshTargetStale) notice(state, "account.stale");
		} catch {
			if (live(state) && version === state.version) state.failed = true;
		} finally {
			state[pending] = false;
			if (row) state.refreshing = undefined;
			if (live(state)) changed.Fire();
		}
	}

	async function mutate(state, row, action) {
		if (!state.panel || !live(state) || state.mutating || state.manual || state.automatic ||
			!state.data.accounts.includes(row)) return;
		const { index } = row;
		const reset = action === "reset";
		const target = reset ? row.resetTarget : row.accountTarget;
		if (!target || (reset && (!row.enabled || !row.resetCredits))) return;
		state.mutating = true;
		changed.Fire();
		let submitted = false;
		try {
			if (reset || action === "remove") {
				const confirmed = await Dialog.ConfirmAsync({
					title: I18n.T(reset ? "reset.title" : "account.deleteTitle", { index }),
					body: I18n.T(reset ? "reset.description" : "account.deleteDescription"),
					confirmLabel: I18n.T(reset ? "reset" : "account.delete"), destructive: true,
				});
				if (confirmed !== true || !live(state)) return;
			}
			submitted = true;
			++state.version;
			state.notice = undefined;
			if (action === "enable" || action === "disable") state.toggle = { target, action };
			changed.Fire();
			const input = { index, target };
			if (reset) {
				const outcome = await state.rpc.redeem(input);
				notice(state, `reset.${outcome}`, index);
				return;
			}
			const { outcome, native } = await state.rpc.update(input, action);
			if (outcome !== "updated") {
				notice(state, `account.${outcome}`, index);
			} else if (action === "remove" && !disposed) {
				// Once submitted, complete both legs on the original server even after
				// a route change. Never publish the result into a different session.
				const signOut = state.rpc.signOut(native);
				if (live(state)) {
					notice(state, "account.removed", index);
					await cached(state);
				}
				notice(state, `account.signOut.${await signOut}`, index);
			} else {
				notice(state, action === "enable" ? "account.enabledNotice" : "account.disabledNotice", index);
			}
		} catch {
			notice(state, submitted ? "operation.uncertain" : "operation.dialogFailed");
		} finally {
			state.mutating = false;
			if (submitted && live(state)) await refresh(state, false);
			state.toggle = undefined;
			if (live(state)) changed.Fire();
		}
	}

	async function tick(state, opening) {
		if (!live(state)) return;
		if (!state.panel || opening) await cached(state);
		if (!live(state)) return;
		timer = task.delay(state.panel ? PANEL_SECONDS : HEADER_SECONDS, () => tick(state, false));
		if (!state.panel || (opening && state.version !== 0)) return;
		if (opening) {
			const now = System.Now();
			for (const [key, time] of checked) {
				if (now - time >= OPEN_THROTTLE_MS) checked.delete(key);
			}
			const key = JSON.stringify([state.server, state.directory]);
			if (checked.has(key)) return;
			checked.set(key, now);
		}
		await refresh(state, false);
	}

	// Layout has no panel-visibility signal. Observe its synchronous value from
	// both contributions; only the deferred task may start a server request.
	function observe(props, header) {
		if (disposed) return;
		const session = Sessions.Routed();
		if (!session?.id || !session.serverId || !session.directory || session.id !== props.sessionId ||
			session.directory !== props.directory) return;
		const same = sameSession(current, session);
		// The narrow More switcher isn't part of the desktop tab strip tracked
		// by PanelState. Its selected view replaces the active timeline.
		const mobile = header ? !!(same && current.mobile && !current.closed && !props.active && Layout.Narrow())
			: props.placement === "mobile";
		const panel = mobile || Layout.PanelState(TAB, session.id) === "visible";
		if (!header && (!props.active || !panel)) return;
		const active = panel || props.active === true;
		if (same && !current.closed && current.panel === panel && current.mobile === mobile && current.active === active) return current;
		const data = same ? current.data : undefined;
		stop();
		const state = {
			serial: ++serial, id: session.id, server: session.serverId, directory: session.directory, panel, mobile, active, data,
			rpc: client(Server, session.serverId, session.directory), version: 0, expanded: new Set(),
		};
		current = state;
		if (active) timer = task.defer(() => tick(state, true));
		return state;
	}

	function close(props) {
		if (current?.panel && current.id === props.sessionId && current.directory === props.directory) {
			current.closed = true;
			if (timer) task.cancel(timer);
			timer = undefined;
		}
		changed.Fire();
	}

	Sessions.RoutedChanged.Connect(() => {
		if (!sameSession(current, Sessions.Routed())) stop();
		changed.Fire();
	});
	ctx.Disposing.Connect(() => {
		disposed = true;
		stop();
	});
	return { observe, changed, refresh, mutate, live, close };
}

module.exports = { createQuota, TAB };
