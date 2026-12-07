import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { __test, runInstaller } from "../packages/cli/scripts/install-oc-codex-multi-auth-core.js";

const core = "@ads/oc-codex-multi-auth-core";
const server = "@ads/oc-codex-multi-auth-server";
const tui = "@ads/oc-codex-multi-auth-tui";
const legacy = "@ads/oc-codex-multi-auth";

it("preserves package options and scoped local checkout paths across role migration", async () => {
	const home = await mkdtemp(join(tmpdir(), "installer-local-"));
	try {
		const checkout = join(home, "packages", "@ads", "my-local-plugin");
		await mkdir(checkout, { recursive: true });
		await writeFile(join(checkout, "package.json"), JSON.stringify({ name: core }));
		const options = { debug: true };
		expect(__test.normalizePluginList([checkout, [`${legacy}@latest`, options]])).toEqual([checkout, [server, options]]);
		expect(__test.mergeTuiConfig({ plugins: [{ package: legacy, options }] }, undefined, { v2: true })).toEqual({ plugins: [{ package: tui, options }] });
	} finally { await rm(home, { recursive: true, force: true }); }
});

it("update evicts cached Core, extensions, and legacy versions, but not neighboring packages", async () => {
	const home = await realpath(await mkdtemp(join(tmpdir(), "installer-cache-")));
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		const cache = join(home, ".cache", "opencode");
		const roots = ["packages", "npm"].map((dir) => join(cache, dir));
		for (const root of roots) {
			for (const pkg of [core, server, tui, legacy, `${core}-unrelated`]) {
				await mkdir(join(root, `${pkg}@1.0.0`), { recursive: true });
			}
		}
		await runInstaller(["update"], { env: { HOME: home, USERPROFILE: home } });
		for (const root of roots) {
			for (const pkg of [core, server, tui, legacy]) expect(existsSync(join(root, `${pkg}@1.0.0`))).toBe(false);
			expect(existsSync(join(root, `${core}-unrelated@1.0.0`))).toBe(true);
		}
		expect(existsSync(join(home, ".config"))).toBe(false);
	} finally {
		log.mockRestore();
		await rm(home, { recursive: true, force: true });
	}
});
