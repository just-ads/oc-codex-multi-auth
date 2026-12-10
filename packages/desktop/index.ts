import { acquireCore, setupDesktopQuota } from "@ads/oc-codex-multi-auth-core";
import type { Plugin } from "@opencode/plugin";

export default {
	id: "oc-codex-multi-auth-desktop",
	async setup(context: Plugin.Context) {
		const core = await acquireCore(context);
		try {
			const stopQuota = await setupDesktopQuota(context, core.toolContext);
			return async () => {
				try { await stopQuota(); }
				finally { await core.release(); }
			};
		} catch (error) {
			await core.release();
			throw error;
		}
	},
};
