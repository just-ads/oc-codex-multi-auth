import { mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (original) => ({
	...await original<typeof import("node:os")>(),
	homedir: () => home.path,
}));
vi.mock("../packages/core/lib/logger.js", () => ({ logWarn: vi.fn() }));

describe("config hot reload", () => {
	let configPath: string;
	beforeEach(() => {
		vi.resetModules();
		vi.clearAllMocks();
		home.path = mkdtempSync(join(tmpdir(), "config-hot-reload-"));
		mkdirSync(join(home.path, ".opencode"));
		configPath = join(home.path, ".opencode", "openai-codex-auth-config.json");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(home.path, { recursive: true, force: true });
	});

	it("reuses the parsed object when the file stat is unchanged", async () => {
		writeFileSync(configPath, '{"retryAllAccountsRateLimited":true}');
		const { loadPluginConfig } = await import("../packages/core/lib/config.js");
		const first = loadPluginConfig();
		expect(loadPluginConfig()).toBe(first);
	});

	it("reloads changed values when size changes with the same mtime", async () => {
		writeFileSync(configPath, '{"retryAllAccountsRateLimited":true}');
		utimesSync(configPath, 100, 100);
		const { loadPluginConfig } = await import("../packages/core/lib/config.js");
		const first = loadPluginConfig();
		writeFileSync(configPath, '{"retryAllAccountsRateLimited":false}');
		utimesSync(configPath, 100, 100);
		const second = loadPluginConfig();
		expect(second).not.toBe(first);
		expect(second.retryAllAccountsRateLimited).toBe(false);
	});

	it("reloads different same-size content with unchanged mtime", async () => {
		const firstContent = '{"retryAllAccountsMaxRetries":1}';
		const secondContent = '{"retryAllAccountsMaxRetries":2}';
		expect(secondContent).toHaveLength(firstContent.length);
		writeFileSync(configPath, firstContent);
		utimesSync(configPath, 100, 100);
		const { loadPluginConfig } = await import("../packages/core/lib/config.js");
		const first = loadPluginConfig();
		writeFileSync(configPath, secondContent);
		utimesSync(configPath, 100, 100);
		const second = loadPluginConfig();
		expect(second).not.toBe(first);
		expect(second.retryAllAccountsMaxRetries).toBe(2);
	});

	it("reloads when mtime changes with the same size", async () => {
		writeFileSync(configPath, '{"retryAllAccountsMaxRetries":1}');
		const { loadPluginConfig } = await import("../packages/core/lib/config.js");
		loadPluginConfig();
		const previous = statSync(configPath);
		writeFileSync(configPath, '{"retryAllAccountsMaxRetries":2}');
		utimesSync(configPath, previous.atime, new Date(previous.mtimeMs + 1000));
		expect(loadPluginConfig().retryAllAccountsMaxRetries).toBe(2);
	});

	it("keeps the last usable config during deletion and notices recreation", async () => {
		const { loadPluginConfig } = await import("../packages/core/lib/config.js");
		const defaults = loadPluginConfig();
		expect(loadPluginConfig()).toBe(defaults);
		writeFileSync(configPath, '{"rotationStrategy":"sticky"}');
		expect(loadPluginConfig().rotationStrategy).toBe("sticky");
		unlinkSync(configPath);
		expect(loadPluginConfig().rotationStrategy).toBe("sticky");
		writeFileSync(configPath, '{"rotationStrategy":"round-robin"}');
		expect(loadPluginConfig().rotationStrategy).toBe("round-robin");
	});
	it.each(['{', 'null', '[]'])("keeps the global pool selected while the config is invalid: %s", async (invalid) => {
		writeFileSync(configPath, '{"perProjectAccounts":false,"retryAllAccountsRateLimited":false}');
		const { loadPluginConfig } = await import("../packages/core/lib/config.js");
		const valid = loadPluginConfig();
		writeFileSync(configPath, invalid);
		expect(loadPluginConfig()).toBe(valid);
		expect(loadPluginConfig().perProjectAccounts).toBe(false);
		writeFileSync(configPath, '{"perProjectAccounts":true}');
		expect(loadPluginConfig().perProjectAccounts).toBe(true);
	});

	it("warns only once per parse and keeps env getters live", async () => {
		writeFileSync(configPath, '{"fallbackOnUnsupportedCodexModel":true}');
		const { loadPluginConfig, getCodexTuiMaskEmail } = await import("../packages/core/lib/config.js");
		const { logWarn } = await import("../packages/core/lib/logger.js");
		const first = loadPluginConfig();
		loadPluginConfig();
		expect(logWarn).toHaveBeenCalledTimes(1);
		vi.stubEnv("CODEX_TUI_MASK_EMAIL", "1");
		expect(getCodexTuiMaskEmail(first)).toBe(true);
		vi.stubEnv("CODEX_TUI_MASK_EMAIL", "0");
		expect(getCodexTuiMaskEmail(first)).toBe(false);
	});
});
