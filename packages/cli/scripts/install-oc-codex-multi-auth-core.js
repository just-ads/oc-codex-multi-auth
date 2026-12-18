import { createHash } from "node:crypto";
import { constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DESKTOP_CHANNELS, DESKTOP_PACKAGE_NAME, desktopChannel, detectDesktopVersion } from "./desktop-channel.js";
import { editDesktopConfig } from "./desktop-config.js";

const CORE_PACKAGE_NAME = "@ads/oc-codex-multi-auth-core";
const CLI_PACKAGE_NAME = "@ads/oc-codex-multi-auth-cli";
const SERVER_PACKAGE_NAME = "@ads/oc-codex-multi-auth-server";
const TUI_PACKAGE_NAME = "@ads/oc-codex-multi-auth-tui";
const BINARY_NAME = "oc-codex-multi-auth";
const LEGACY_PACKAGE_NAMES = ["@ads/oc-codex-multi-auth", "oc-codex-multi-auth", "oc-chatgpt-multi-auth"];
const ORIGIN_HISTORY_FILE_NAME = "oc-codex-multi-auth-origin.json";
const WINDOWS_RENAME_RETRY_ATTEMPTS = 5;
const WINDOWS_RENAME_RETRY_BASE_DELAY_MS = 10;
const STALE_MANAGED_MODEL_KEYS = new Set([
	"gpt-5.2",
	"gpt-5.3-codex",
	"gpt-5.4",
	// Retired per OpenAI's docs and dropped from the templates: gpt-5.4-mini left
	// Codex (ChatGPT sign-in) on 2026-08-31; gpt-5-codex and the gpt-5.1-codex
	// family were shut down on 2026-07-23 (developers.openai.com/api/docs/deprecations).
	"gpt-5.4-mini",
	"gpt-5-codex",
	"gpt-5.1-codex",
	"gpt-5.1-codex-max",
	"gpt-5.1-codex-mini",
	...["none", "low", "medium", "high", "xhigh"].map((e) => `gpt-5.4-mini-${e}`),
	...["low", "medium", "high"].map((e) => `gpt-5-codex-${e}`),
	...["low", "medium", "high"].map((e) => `gpt-5.1-codex-${e}`),
	...["low", "medium", "high", "xhigh"].map((e) => `gpt-5.1-codex-max-${e}`),
	...["medium", "high"].map((e) => `gpt-5.1-codex-mini-${e}`),
]);
const STANDALONE_COMMANDS = new Set(["doctor", "status", "list", "limits", "dashboard", "health", "diag", "warm", "rotation", "cleanup"]);
const INSTALLER_COMMANDS = new Set(["install"]);
const UPDATE_COMMANDS = new Set(["update"]);

function splitCommandArgv(argv) {
	const [first, ...rest] = argv;
	if (!first) return { kind: "install", argv };
	if (INSTALLER_COMMANDS.has(first)) return { kind: "install", argv: rest };
	if (UPDATE_COMMANDS.has(first)) return { kind: "update", argv: rest };
	if (STANDALONE_COMMANDS.has(first)) return { kind: "standalone", command: first, argv: rest };
	if (first.startsWith("-")) return { kind: "install", argv };
	return { kind: "unknown", command: first, argv: rest };
}

function parseStandaloneArgs(argv) {
	const options = {
		json: false,
		includeSensitive: false,
		deep: false,
		fix: false,
		tag: undefined,
		configPath: undefined,
		sort: undefined,
		direction: undefined,
		refresh: false,
		help: false,
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--json") options.json = true;
		else if (arg === "--refresh") options.refresh = true;
		else if (arg === "--sort") {
			options.sort = parseLimitsSortField(takeFlagValue(argv, index, arg));
			index += 1;
		}
		else if (arg.startsWith("--sort=")) options.sort = parseLimitsSortField(arg.slice("--sort=".length));
		else if (arg === "--asc") options.direction = "asc";
		else if (arg === "--desc") options.direction = "desc";
		else if (arg === "--include-sensitive") options.includeSensitive = true;
		else if (arg === "--deep") options.deep = true;
		else if (arg === "--fix") options.fix = true;
		else if (arg === "--tag") {
			options.tag = takeFlagValue(argv, index, arg);
			index += 1;
		}
		else if (arg.startsWith("--tag=")) options.tag = arg.slice("--tag=".length);
		else if (arg === "--config-path") {
			options.configPath = takeFlagValue(argv, index, arg);
			index += 1;
		}
		else if (arg.startsWith("--config-path=")) options.configPath = arg.slice("--config-path=".length);
		else if (arg === "--help" || arg === "-h") options.help = true;
		else throw new Error(`Unknown option for standalone command: ${arg}`);
	}
	// An empty --config-path used to fall through to project/global resolution
	// and silently report on the wrong pool; refuse it like a missing value.
	if (options.configPath !== undefined && options.configPath.trim() === "") {
		throw new Error("--config-path requires a non-empty path.");
	}
	return options;
}

/**
 * The value after a space-separated flag: absent or another `--flag` means the
 * caller never supplied one (`--config-path --json` must not swallow `--json`
 * as a path). Bare `-x` values stay legal — account file names can start with
 * a dash, and only the `--` spellings are ambiguous with this CLI's options.
 */
function takeFlagValue(argv, index, flag) {
	const value = argv[index + 1];
	if (value === undefined || value.startsWith("--")) {
		throw new Error(`Missing value for ${flag}.`);
	}
	return value;
}

const LIMITS_SORT_ALIASES = new Map([
	["account", "account"],
	["number", "account"],
	["usage", "usage"],
	["used", "usage"],
	["reset", "reset"],
	["renewal", "reset"],
]);

function parseLimitsSortField(value) {
	const field = LIMITS_SORT_ALIASES.get(String(value ?? "").trim().toLowerCase());
	if (!field) {
		throw new Error(`Unknown --sort value: ${value ?? "(missing)"} (expected account, usage, or reset)`);
	}
	return field;
}

function getManagedPackageNames() {
	return [CORE_PACKAGE_NAME, SERVER_PACKAGE_NAME, TUI_PACKAGE_NAME, ...LEGACY_PACKAGE_NAMES];
}

export function normalizePathForCompare(path, resolveRealPath = realpathSync) {
	const resolved = resolve(path);
	try {
		const realPath = resolveRealPath(resolved);
		return process.platform === "win32" ? realPath.toLowerCase() : realPath;
	} catch {
		return process.platform === "win32" ? resolved.toLowerCase() : resolved;
	}
}

export function isDirectRunPath(argvPath, modulePath, resolveRealPath = realpathSync) {
	if (!argvPath || !modulePath) return false;
	return (
		normalizePathForCompare(argvPath, resolveRealPath) ===
		normalizePathForCompare(modulePath, resolveRealPath)
	);
}

function printHelp(write = console.log) {
	write(`Usage: ${BINARY_NAME} [command] [options]\n\n` +
		"Commands:\n" +
		"  install             Register plugin entries (default with no command)\n" +
		"  update              Refresh the package cache and align an existing managed Desktop channel\n" +
		"  doctor              Run local account/config diagnostics\n" +
		"  status              Show account/config status\n" +
		"  list                List configured accounts\n" +
		"  cleanup             Preview possible native Codex logins outside visible pools; see cleanup --help\n" +
		"  limits              Show 5-hour and weekly usage for each account\n" +
		"  dashboard           Print dashboard guidance\n" +
		"  health              Check local token/account health\n" +
		"  diag                Alias for doctor --deep\n" +
		"  warm                Open every enabled account's usage window now (one request each)\n" +
		"  rotation validate   Validate a trusted .mjs policy offline [module] [--fixtures file] [--json]\n\n" +
		"Limits options:\n" +
		"  --sort account|usage|reset  Order accounts by number, by usage, or by next reset\n" +
		"  --asc, --desc               Direction (default --asc: lowest number, least used, earliest reset)\n" +
		"  --refresh                   Read every account live instead of the plugin's last readings\n\n" +
		`Installer usage: ${BINARY_NAME} install [--v2 [--desktop]] [--server] [--tui] [--plugin-only|--modern|--full|--legacy] [--dry-run] [--no-cache-clear]\n` +
		`Updater usage:   ${BINARY_NAME} update [--dry-run]\n\n` +
		"Default behavior:\n" +
		"  - Registers plugin entries without changing provider.openai\n" +
		"  - Registers Core only on a fresh install; preserves previously registered extensions\n" +
		"  - Installs model catalogs only with --modern, --full, or --legacy\n" +
		"  - Uses unpinned Core, Server, and TUI package registrations\n" +
		"  - Clears OpenCode plugin cache\n\n" +
		"Options:\n" +
		"  --plugin-only      Register plugins without changing provider.openai\n" +
		"  --v2               Register for OpenCode V2\n" +
		"  --server           Also register the Server agent tools\n" +
		"  --tui              Also register the prompt quota UI (V1 tui.json; V2 cli.json)\n" +
		"  --desktop          Also register the Desktop quota panel (requires --v2; does not install the app)\n" +
		"                     Set OPENCODE_DESKTOP_VERSION to override host detection (e.g. 2.5.1 or 2.6.0)\n" +
		"  --modern           Force compact modern config (15 base OAuth models + --variant presets)\n" +
		"  --full             Install compact base models plus 84 explicit selector entries\n" +
		"  --legacy           Force explicit legacy config (84 preset model entries)\n" +
		"  --dry-run          Show actions without writing\n" +
		"  --no-cache-clear   Skip clearing OpenCode cache\n" +
		"  --version          Print the CLI version\n"
	);
}

/** Read the version of this executable, not the plugin it installs. */
function readPackageVersion() {
	try {
		const parsed = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf-8"));
		return typeof parsed?.version === "string" && parsed.version.trim()
			? parsed.version.trim()
			: "unknown";
	} catch {
		return "unknown";
	}
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(scriptDir, "..");
const modernTemplatePath = join(packageRoot, "config", "opencode-modern.json");
const legacyTemplatePath = join(packageRoot, "config", "opencode-legacy.json");

function log(message) {
	console.log(message);
}

function delay(ms) {
	return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function isWindowsLockError(error) {
	const code = error?.code;
	return code === "EPERM" || code === "EBUSY";
}

function formatErrorForLog(error) {
	if (error instanceof Error) {
		return error.message;
	}
	return String(error);
}

function resolveHomeDirectory(env = process.env) {
	// Every write this CLI makes is rooted at the home directory, so a
	// relative or empty HOME/USERPROFILE is not "home-shaped": resolving it
	// would drop `.config` and `.opencode` into whatever directory the command
	// happened to run from. Only absolute values are honored.
	const provided = [env.HOME, env.USERPROFILE].filter(
		(value) => typeof value === "string" && value.trim() !== "",
	);
	const absolute = provided.find((value) => isAbsolute(value));
	if (absolute !== undefined) {
		return absolute;
	}
	const detected = homedir();
	// os.homedir() echoes $HOME verbatim on POSIX, so the same relative/empty
	// value can come straight back; refuse rather than write cwd-relative.
	if (!isAbsolute(detected)) {
		throw new Error(
			`Cannot resolve an absolute home directory (HOME=${JSON.stringify(env.HOME)}, ` +
				`USERPROFILE=${JSON.stringify(env.USERPROFILE)}). ` +
				"Set HOME to an absolute path; refusing to write config relative to the working directory.",
		);
	}
	// A silent passwd-database home is surprising in a CLI whose writes all
	// live under the home directory: say where files will actually go.
	log(
		provided.length > 0
			? `Warning: the configured home directory ${JSON.stringify(provided[0])} is not an absolute path; using the OS-reported home directory (${detected}).`
			: `Warning: neither HOME nor USERPROFILE is set; using the OS-reported home directory (${detected}).`,
	);
	return detected;
}

/** Resolve both JSON and JSONC config locations before changing V2 registration. */
function buildPaths(homeDir) {
	const configDir = join(homeDir, ".config", "opencode");
	const cacheDir = join(homeDir, ".cache", "opencode");
	return {
		homeDir,
		configDir,
		configPath: join(configDir, "opencode.json"),
		jsoncConfigPath: join(configDir, "opencode.jsonc"),
		tuiConfigPath: join(configDir, "tui.json"),
		tuiJsoncPath: join(configDir, "tui.jsonc"),
		cliConfigPath: join(configDir, "cli.json"),
		cacheDir,
		cacheNodeModulesPaths: getManagedPackageNames().map((name) => join(cacheDir, "node_modules", name)),
		cachePackagePaths: getManagedPackageNames().flatMap((name) => [
			join(cacheDir, "packages", name),
			join(cacheDir, "packages", `${name}@latest`),
		]),
		// OpenCode 2.x installs config-file plugins through its own npm cache:
		// `npm/<specifier>/<timestamp>/` (e.g. npm/oc-codex-multi-auth@latest/<ts>/).
		// Leaving it behind is a stale tree `update` never cleared.
		cacheNpmDir: join(cacheDir, "npm"),
		cacheBunLock: join(cacheDir, "bun.lock"),
		cachePackageJson: join(cacheDir, "package.json"),
		originHistoryPath: join(homeDir, ".opencode", ORIGIN_HISTORY_FILE_NAME),
		modernTemplatePath,
		legacyTemplatePath,
	};
}

const INSTALLER_FLAGS = new Set([
	"--help",
	"-h",
	"--version",
	"--plugin-only",
	"--v2",
	"--server",
	"--tui",
	"--desktop",
	"--modern",
	"--full",
	"--legacy",
	"--dry-run",
	"--no-cache-clear",
]);

/** Keep V2 plugin-only installation separate from V1 model catalog modes. */
function parseCliArgs(argv = process.argv.slice(2)) {
	const args = new Set(argv);
	if (args.has("--help") || args.has("-h")) {
		return {
			wantsHelp: true,
		};
	}
	if (args.has("--version")) {
		return {
			wantsHelp: false,
			wantsVersion: true,
		};
	}
	const unknown = argv.find((arg) => !INSTALLER_FLAGS.has(arg));
	if (unknown !== undefined) {
		throw new Error(`Unknown option for install command: ${unknown}`);
	}

	const requestedModern = args.has("--modern");
	const requestedFull = args.has("--full");
	const requestedLegacy = args.has("--legacy");
	const explicitPluginOnly = args.has("--plugin-only");

	const requestedModes = [requestedModern, requestedFull, requestedLegacy]
		.filter(Boolean).length;
	if (requestedModes > 1) {
		throw new Error("Choose only one of --modern, --full, or --legacy.");
	}
	if (explicitPluginOnly && requestedModes > 0) {
		throw new Error("--plugin-only cannot be combined with --modern, --full, or --legacy.");
	}
	const pluginOnly = explicitPluginOnly || requestedModes === 0;
	if (args.has("--desktop") && !args.has("--v2")) {
		throw new Error("--desktop requires --v2.");
	}
	if (args.has("--v2") && !pluginOnly) {
		throw new Error("--v2 registers the plugin only; omit --modern, --full, and --legacy.");
	}

	return {
		wantsHelp: false,
		dryRun: args.has("--dry-run"),
		skipCacheClear: args.has("--no-cache-clear"),
		pluginOnly,
		v2: args.has("--v2"),
		server: args.has("--server"),
		tui: args.has("--tui"),
		desktop: args.has("--desktop"),
		configMode: requestedFull ? "full" : requestedLegacy ? "legacy" : "modern",
	};
}

function parseUpdateArgs(argv) {
	const args = new Set(argv);
	const supported = new Set(["--dry-run", "--help", "-h"]);
	const unknown = argv.find((arg) => !supported.has(arg));
	if (unknown) {
		throw new Error(`Unknown option for update command: ${unknown}`);
	}
	return {
		wantsHelp: args.has("--help") || args.has("-h"),
		dryRun: args.has("--dry-run"),
	};
}

const MANAGED_PACKAGE_ENTRY = "managed-package";
const LOCAL_CHECKOUT_ENTRY = "local-checkout";
const UNRELATED_ENTRY = "unrelated";
const DECLARED_NAME_LOOKUP_DEPTH = 3;

/** Extract a package/path from V1 tuples or native V2 plugin objects. */
function pluginEntrySpecifier(entry) {
	if (typeof entry === "string") return entry;
	if (isPlainObject(entry) && typeof entry.package === "string") return entry.package;
	// `[specifier, options]` configures a plugin without changing where it loads from.
	if (Array.isArray(entry) && typeof entry[0] === "string") return entry[0];
	return null;
}

function withPluginSpecifier(entry, target) {
	if (Array.isArray(entry)) return [target, ...entry.slice(1)];
	if (isPlainObject(entry)) return { ...entry, package: target };
	return target;
}

/**
 * Spellings that can only mean a location on disk: absolute paths, `~`,
 * `./`/`../`, Windows drive letters, and UNC shares. Anything else that merely
 * contains a separator (`@scope/name`, git URLs, `npm:` aliases) is ambiguous
 * and counts as a path only when it resolves on this machine.
 */
function isExplicitPathSpecifier(specifier) {
	return (
		/^[a-zA-Z]:[\\/]/.test(specifier) ||
		/^[\\/]/.test(specifier) ||
		/^~[\\/]/.test(specifier) ||
		/^\.\.?[\\/]/.test(specifier)
	);
}

/**
 * The path an entry names, exactly as the config spells it - and only when the
 * specifier actually is a path. A `/` alone does not make one: registry and
 * URL spellings can end in `oc-codex-multi-auth` without naming this package's
 * checkout, so an ambiguous specifier counts only when it resolves on disk.
 */
function pluginEntryPath(specifier, baseDirectory) {
	const trimmed = specifier.trim();
	if (!trimmed) return null;
	if (/^file:\/\//i.test(trimmed)) {
		try {
			return fileURLToPath(trimmed);
		} catch {
			return null;
		}
	}
	if (isExplicitPathSpecifier(trimmed)) return trimmed;
	if (!trimmed.includes("/") && !trimmed.includes("\\")) return null;
	const inspectionPath = resolveInspectionPath(trimmed, baseDirectory);
	return inspectionPath && existsSync(inspectionPath) ? trimmed : null;
}

function pluginPathSegments(entryPath) {
	return entryPath.replaceAll("\\", "/").replace(/\/+$/, "").split("/").filter(Boolean);
}

/**
 * Compared as written, without resolving symlinks: this asks whether an entry
 * names something `clearCache` removes, and `clearCache` removes the paths
 * exactly as it spells them - `rm` unlinks a symlink rather than descending
 * into it. Cache eviction resolves symlinks because it decides the opposite
 * question, whether a recursive delete is safe.
 */
function isInsideDirectory(candidate, directory, platform) {
	const fold = (value) => (platform === "win32" ? value.toLowerCase() : value);
	const relativePath = relative(fold(resolve(directory)), fold(resolve(candidate)));
	return relativePath !== "" && !relativePath.startsWith("..") && !isAbsolute(relativePath);
}

function isPackageManagerPath(entryPath, options = {}) {
	const { platform = process.platform, cacheDirectory, inspectionPath } = options;
	// Windows reaches one directory under many spellings, so `NODE_MODULES`
	// there is the same package-manager output as `node_modules`. Elsewhere the
	// two are different directories and must stay so.
	const segments = pluginPathSegments(entryPath).map((segment) =>
		platform === "win32" ? segment.toLowerCase() : segment,
	);
	if (
		segments.some(
			(segment, index) =>
				segment === "node_modules" ||
				// Recognize the conventional OpenCode cache even without a
				// supplied cacheDirectory. packages/@scope/foo in a monorepo
				// (even a versioned checkout) is not package-manager output.
				(segment === "packages" && segments[index - 1] === "opencode" && segments[index - 2] === ".cache"),
		)
	) {
		return true;
	}
	// The cache is where this installer puts its own copies, and `clearCache`
	// empties it on the same run. Reading spelling alone leaves the cache's
	// unversioned `packages/<name>` looking like somebody's monorepo, so the
	// entry is kept while the directory under it is deleted - a config left
	// pointing at nothing. Whose directory it is settles that; the spelling
	// cannot.
	return Boolean(
		cacheDirectory &&
			inspectionPath &&
			isInsideDirectory(inspectionPath, cacheDirectory, platform),
	);
}

/**
 * Where an entry points, for reading metadata about it only. OpenCode resolves
 * a relative entry against the config file that declares it, so that directory
 * is what makes such a path mean anything; the installer's working directory
 * would name somewhere else entirely. Null when a relative entry arrives with
 * no declaring directory to resolve it against.
 */
function resolveInspectionPath(entryPath, baseDirectory) {
	if (isAbsolute(entryPath)) return entryPath;
	return baseDirectory ? resolve(baseDirectory, entryPath) : null;
}

/**
 * Last-resort identification for a path that is not present on this machine.
 * Spelling alone never authorizes deleting an entry; it only names the package a
 * missing path was probably meant to point at.
 */
function managedNameFromPathSpelling(entryPath, packageNames) {
	const segments = pluginPathSegments(entryPath);
	if (segments.at(-1) === "dist") segments.pop();
	const last = segments.at(-1);
	if (!last) return null;
	let candidate = last.toLowerCase();
	try {
		candidate = decodeURIComponent(candidate);
	} catch {
		// Keep the raw segment when it carries a malformed escape.
	}
	const versionSuffix = candidate.indexOf("@", 1);
	if (versionSuffix > 0) candidate = candidate.slice(0, versionSuffix);
	const scope = segments.at(-2);
	if (scope?.startsWith("@")) candidate = `${scope.toLowerCase()}/${candidate}`;
	return packageNames.find((name) => name.toLowerCase() === candidate) ?? null;
}

function readDeclaredPackageName(directoryPath) {
	try {
		const manifestPath = join(directoryPath, "package.json");
		// A FIFO/device manifest would block readFileSync on open forever.
		if (specialFileError(manifestPath)) return null;
		const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
		const name = parsed?.name;
		return typeof name === "string" && name.trim() ? name.trim() : null;
	} catch {
		return null;
	}
}

/** An entry may point at a build output inside the package, so walk upwards. */
function resolveDeclaredPackageName(entryPath) {
	if (!isAbsolute(entryPath)) return null;
	let current = resolve(entryPath);
	for (let depth = 0; depth <= DECLARED_NAME_LOOKUP_DEPTH; depth += 1) {
		const name = readDeclaredPackageName(current);
		if (name) return name;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
	return null;
}

/**
 * Decides what a plugin entry is, by identity rather than by spelling.
 *
 * The distinction that matters is not which package an entry names but who
 * chose the location. A bare specifier or a path inside `node_modules` is a
 * reference the installer itself produced and may retire. Any other path is
 * somewhere a human deliberately pointed OpenCode - a checkout of this package
 * being developed on, most often - and is never the installer's to remove.
 */
function classifyPluginEntry(entry, options = {}) {
	const {
		resolveDeclaredName = resolveDeclaredPackageName,
		baseDirectory,
		cacheDirectory,
		platform = process.platform,
		packageNames = getManagedPackageNames(),
	} = options;
	const specifier = pluginEntrySpecifier(entry);
	if (specifier === null) return { kind: UNRELATED_ENTRY, name: null };

	const entryPath = pluginEntryPath(specifier, baseDirectory);
	if (entryPath === null) {
		const bare = specifier.trim().toLowerCase();
		const name = packageNames.find(
			(managed) =>
				bare === managed.toLowerCase() || bare.startsWith(`${managed.toLowerCase()}@`),
		);
		return name
			? { kind: MANAGED_PACKAGE_ENTRY, name }
			: { kind: UNRELATED_ENTRY, name: null };
	}

	const inspectionPath = resolveInspectionPath(entryPath, baseDirectory);
	const declaredName = inspectionPath ? resolveDeclaredName(inspectionPath) : null;
	const managedName = declaredName
		? packageNames.find(
			(managed) => managed.toLowerCase() === declaredName.toLowerCase(),
		) ?? null
		: managedNameFromPathSpelling(entryPath, packageNames);

	if (!managedName) return { kind: UNRELATED_ENTRY, name: null };

	return isPackageManagerPath(entryPath, { platform, cacheDirectory, inspectionPath })
		? { kind: MANAGED_PACKAGE_ENTRY, name: managedName }
		: {
			kind: LOCAL_CHECKOUT_ENTRY,
			name: managedName,
			path: inspectionPath ?? entryPath,
			resolvesOnDisk: Boolean(inspectionPath && existsSync(inspectionPath)),
		};
}

/**
 * Ensures this plugin is registered exactly once, without changing how an
 * existing registration is spelled. Appending the published package name is the
 * fallback for a config that does not reference the plugin at all, not the
 * canonical form every config is rewritten into.
 */
function normalizePluginList(list, onNotice, options = {}) {
	let entries;
	if (Array.isArray(list)) {
		entries = list.filter((entry) => entry !== null && entry !== undefined && entry !== "");
	} else if (list === undefined || list === null || list === "") {
		entries = [];
	} else {
		// `"plugin": "some-plugin"` / `42` / `{...}` is not the list OpenCode
		// loads, but it is still a value the user wrote — folding it into the
		// managed list keeps it instead of silently dropping it.
		onNotice?.(
			`Warning: the existing "plugin" value is ${typeof list === "object" ? "an object" : `a ${typeof list}`}, not a list; ` +
				"it is being wrapped into the plugin list so the prior value is kept alongside the managed registration.",
		);
		entries = [list];
	}
	const desktop = !options.terminal && options.desktop;
	const classificationOptions = desktop
		? { ...options, packageNames: [...getManagedPackageNames(), DESKTOP_PACKAGE_NAME] }
		: options;
	const classifications = entries.map((entry) => classifyPluginEntry(entry, classificationOptions));
	// The old combined package had different entrypoints in host and terminal
	// config. Migrate only the role actually registered in this file.
	const role = (name) => LEGACY_PACKAGE_NAMES.includes(name)
		? (options.terminal ? TUI_PACKAGE_NAME : SERVER_PACKAGE_NAME) : name;
	const local = new Set(classifications.filter((c) => c.kind === LOCAL_CHECKOUT_ENTRY).map((c) => role(c.name)));
	const required = new Set(options.terminal ? [] : [CORE_PACKAGE_NAME]);
	if (!options.terminal && options.server) required.add(SERVER_PACKAGE_NAME);
	if (options.terminal && options.tui) required.add(TUI_PACKAGE_NAME);
	if (desktop) required.add(DESKTOP_PACKAGE_NAME);
	const replacements = new Map();
	const registered = new Set(local);
	const kept = [];

	entries.forEach((entry, index) => {
		const classification = classifications[index];

		// Desktop channel selection runs separately, before role migration.
		if (classification.name === DESKTOP_PACKAGE_NAME) {
			registered.add(DESKTOP_PACKAGE_NAME);
			kept.push(entry);
			return;
		}

		if (classification.kind === LOCAL_CHECKOUT_ENTRY) {
			kept.push(entry);
			if (classification.resolvesOnDisk === false) {
				onNotice?.(
					`Warning: keeping ${classification.path} registered, but it does not resolve on disk; ` +
						"the plugin may not load until the path exists again.",
				);
			} else {
				onNotice?.(
					`Keeping the local ${classification.name} checkout registered at ${classification.path}`,
				);
			}
			return;
		}

		if (classification.kind === MANAGED_PACKAGE_ENTRY) {
			const target = role(classification.name);
			required.add(target);
			if (registered.has(target)) return;
			if (pluginEntrySpecifier(entry) === target) {
				registered.add(target);
				kept.push(entry);
			} else if (!replacements.has(target)) {
				// Keep options on configured tuples / native V2 objects when
				// replacing a pinned or retired package specifier.
				replacements.set(target, withPluginSpecifier(entry, target));
			}
			return;
		}

		kept.push(entry);
	});

	for (const target of required) {
		if (registered.has(target)) continue;
		if (target === DESKTOP_PACKAGE_NAME) kept.push(options.desktopSpecifier ?? target);
		else kept.push(replacements.get(target) ?? target);
	}
	return kept;
}

function readLocalCheckoutSightings(historyPath) {
	try {
		// Same FIFO guard as the other metadata reads: this file sits under
		// ~/.opencode and a special file there must not hang the installer.
		if (specialFileError(historyPath)) return [];
		const parsed = JSON.parse(readFileSync(historyPath, "utf8"));
		const sightings = parsed?.sightings;
		if (!Array.isArray(sightings)) return [];
		return sightings.filter(
			(sighting) =>
				sighting &&
				typeof sighting === "object" &&
				sighting.isLocalCheckout === true &&
				typeof sighting.root === "string" &&
				typeof sighting.lastSeen === "string" &&
				getManagedPackageNames().includes(sighting.name),
		);
	} catch {
		return [];
	}
}

/**
 * A checkout the plugin has run from that the finished config does not
 * register. Reported rather than restored: config history is evidence of what
 * happened, not authority over what the user wants registered now.
 */
function findUnregisteredLocalCheckout(pluginList, historyPath, options = {}) {
	const entries = Array.isArray(pluginList) ? pluginList : [];
	if (entries.some((entry) => classifyPluginEntry(entry, options).kind === LOCAL_CHECKOUT_ENTRY)) {
		return null;
	}
	const latest = readLocalCheckoutSightings(historyPath)
		.sort((left, right) => (Date.parse(left.lastSeen) || 0) - (Date.parse(right.lastSeen) || 0))
		.at(-1);
	if (!latest) return null;
	// The directory has to still hold the package that was recorded there. A
	// path gets reused - a checkout deleted and something else cloned into its
	// place - and a recorded path that now declares another project would
	// otherwise be offered as somewhere to point OpenCode back at.
	const declaredName = resolveDeclaredPackageName(latest.root);
	if (!declaredName || declaredName.toLowerCase() !== String(latest.name).toLowerCase()) {
		return null;
	}
	return latest;
}

function mergeTuiConfig(existingConfig, onNotice, options = {}) {
	// Same unsafe-key drop as the V1 merge below: a `__proto__`/`constructor`/
	// `prototype` own key would otherwise be copied verbatim into tui.json.
	const existing = isPlainObject(existingConfig)
		? Object.fromEntries(Object.entries(existingConfig).filter(([key]) => !isUnsafeMergeKey(key)))
		: {};
	const next = { ...existing };
	const key = options.v2 ? "plugins" : "plugin";
	const list = existing[key];
	if (!options.tui && !(Array.isArray(list) ? list : [list]).some((entry) =>
		classifyPluginEntry(entry, options).kind === MANAGED_PACKAGE_ENTRY)) return existingConfig;
	if (!options.v2 && (typeof next.$schema !== "string" || !next.$schema.trim())) {
		next.$schema = "https://opencode.ai/tui.json";
	}
	next[key] = normalizePluginList(list, onNotice, { ...options, terminal: true });
	return next;
}

function formatJson(obj) {
	return `${JSON.stringify(obj, null, 2)}\n`;
}

/**
 * Key paths whose value is a non-finite number (Infinity/NaN from e.g.
 * `1e400` in the user's file). JSON.stringify renders those as `null`, so
 * the merge must warn before writing rather than silently changing data.
 * The scan is best-effort: recursion is capped well below the depth
 * JSON.stringify itself survives, so the warning pass can never be the
 * first thing to blow the stack on a deeply nested file.
 */
const NONFINITE_SCAN_MAX_DEPTH = 500;

function findNonFiniteNumberPaths(value, path = "$", found = [], depth = 0) {
	if (found.length >= 8 || depth > NONFINITE_SCAN_MAX_DEPTH) return found;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) found.push(path);
		return found;
	}
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index += 1) {
			findNonFiniteNumberPaths(value[index], `${path}[${index}]`, found, depth + 1);
		}
		return found;
	}
	if (isPlainObject(value)) {
		for (const [key, item] of Object.entries(value)) {
			findNonFiniteNumberPaths(item, `${path}.${key}`, found, depth + 1);
		}
	}
	return found;
}

// --- Per-project account pool resolution --------------------------------------
// Mirror of `lib/storage/paths.ts` so the standalone CLI lands on the same
// accounts file the plugin writes: per-project pools under
// `~/.opencode/projects/<project-key>/` when `perProjectAccounts` is enabled,
// the global `~/.opencode/<file>` by default. The plugin
// receives the project directory from the OpenCode hook input; the CLI
// equivalent is the directory the command is run from, overridable through
// `options.projectDir` for tests.

const STANDALONE_ACCOUNTS_FILE_NAME = "oc-codex-multi-auth-accounts.json";
const STANDALONE_FLAGGED_ACCOUNTS_FILE_NAME = "oc-codex-multi-auth-flagged-accounts.json";
const STANDALONE_PLUGIN_CONFIG_FILE_NAME = "openai-codex-auth-config.json";
const STANDALONE_PROJECT_MARKERS = [
	".git",
	"package.json",
	"Cargo.toml",
	"go.mod",
	"pyproject.toml",
	".opencode",
];
const STANDALONE_PROJECT_KEY_HASH_LENGTH = 12;

function normalizeStandaloneProjectPath(projectPath) {
	const resolvedPath = resolve(projectPath);
	const normalizedSeparators = resolvedPath.replace(/\\/g, "/");
	return process.platform === "win32"
		? normalizedSeparators.toLowerCase()
		: normalizedSeparators;
}

function sanitizeStandaloneProjectName(projectPath) {
	const name = basename(projectPath);
	const sanitized = name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return sanitized || "project";
}

function getStandaloneProjectStorageKey(projectPath) {
	const normalizedPath = normalizeStandaloneProjectPath(projectPath);
	const hash = createHash("sha256")
		.update(normalizedPath)
		.digest("hex")
		.slice(0, STANDALONE_PROJECT_KEY_HASH_LENGTH);
	const projectName = sanitizeStandaloneProjectName(normalizedPath).slice(0, 40);
	return `${projectName}-${hash}`;
}

function isStandaloneProjectDirectory(dir) {
	return STANDALONE_PROJECT_MARKERS.some((marker) => existsSync(join(dir, marker)));
}

/**
 * Walk upward from `startDir` looking for a project marker, but never past —
 * or at — the resolved home directory. `~/.opencode` is the global state
 * directory, not a project marker, so reaching $HOME must end the walk;
 * otherwise every command run anywhere under ~ would resolve a phantom
 * `projects/<home-key>/` pool and hide the global accounts file.
 */
function findStandaloneProjectRoot(startDir, homeDir = resolveHomeDirectory()) {
	let current = resolve(startDir);
	const home = resolve(homeDir);
	for (;;) {
		if (current === home) return null;
		if (isStandaloneProjectDirectory(current)) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

/**
 * Mirror of `getPerProjectAccounts` (lib/config.ts): the env override accepts
 * only the literal "1" as true (every other set value is false, per
 * EnvBooleanSchema), then the plugin config file's `perProjectAccounts`, then
 * the shipped default (off). An unreadable config file falls back to the
 * default exactly as `loadPluginConfig` does. The plugin reads its config
 * under `homedir()`; the CLI resolves it under the same home it already uses
 * for the accounts file so a redirected HOME keeps both consistent.
 */
function resolvePerProjectAccounts(env, opencodeDir) {
	const envValue = env.CODEX_AUTH_PER_PROJECT_ACCOUNTS;
	if (envValue !== undefined) return envValue === "1";
	try {
		const configPath = join(opencodeDir, STANDALONE_PLUGIN_CONFIG_FILE_NAME);
		// A FIFO/device here would block readFileSync forever; treat a
		// non-regular file the same as an unreadable one and keep the default.
		if (specialFileError(configPath)) return false;
		const parsed = JSON.parse(readFileSync(configPath, "utf-8"));
		if (isPlainObject(parsed) && typeof parsed.perProjectAccounts === "boolean") {
			return parsed.perProjectAccounts;
		}
	} catch {
		// Missing or unreadable plugin config falls through to the default.
	}
	return false;
}

/**
 * Where the standalone commands read the account pool:
 *   - `explicit` — a `--config-path` file selection, used verbatim;
 *   - `project`  — the per-project pool the plugin would write from this
 *     directory (the file need not exist yet; it is the authoritative pool,
 *     never a silent substitute for the global file);
 *   - `global`   — the shared `~/.opencode` file, when per-project storage is
 *     off or no project root resolves.
 */
function resolveStandaloneStorage(options, env = process.env, projectDir) {
	// An explicitly supplied-but-empty path must not quietly fall through to
	// project/global resolution and then report on a pool the caller never
	// selected.
	if (options.configPath !== undefined && options.configPath !== null && String(options.configPath).trim() === "") {
		throw new Error("--config-path requires a non-empty path.");
	}
	if (options.configPath) {
		return { storagePath: resolve(options.configPath), scope: "explicit", projectRoot: null };
	}
	// The pool path must equal what the plugin runtime resolves — that is
	// `join(os.homedir(), ".opencode")` in lib/storage/paths.ts. Deriving it
	// from `resolveHomeDirectory(env)` (which prefers env.HOME) can diverge
	// from homedir() under a redirected HOME, e.g. Windows shells, and the
	// CLI would report a different pool than the plugin actually uses. The
	// project-root bound uses the same home for the same reason.
	const homeDir = homedir();
	// homedir() bypasses resolveHomeDirectory's absolute-path check — on
	// POSIX it echoes $HOME verbatim, so a relative or empty HOME yields a
	// relative home and `warm`/`status` would write token-bearing state
	// under the working directory. Refuse exactly like the write root does.
	if (!isAbsolute(homeDir)) {
		throw new Error(
			`Cannot resolve an absolute home directory (os.homedir()=${JSON.stringify(homeDir)}; HOME=${JSON.stringify(env.HOME)}). ` +
				"Set HOME to an absolute path; refusing to point account storage at a relative path.",
		);
	}
	const opencodeDir = join(homeDir, ".opencode");
	if (resolvePerProjectAccounts(env, opencodeDir)) {
		const startDir = typeof projectDir === "string" && projectDir.trim()
			? projectDir
			: process.cwd();
		const projectRoot = findStandaloneProjectRoot(startDir, homeDir);
		if (projectRoot) {
			return {
				storagePath: join(
					opencodeDir,
					"projects",
					getStandaloneProjectStorageKey(projectRoot),
					STANDALONE_ACCOUNTS_FILE_NAME,
				),
				scope: "project",
				projectRoot,
			};
		}
	}
	return {
		storagePath: join(opencodeDir, STANDALONE_ACCOUNTS_FILE_NAME),
		scope: "global",
		projectRoot: null,
	};
}

function getStandaloneStoragePath(options, env = process.env, projectDir) {
	return resolveStandaloneStorage(options, env, projectDir).storagePath;
}

/**
 * The flagged (quarantined) pool is a sibling of the active accounts file,
 * exactly as `getFlaggedAccountsPath` in lib/storage/flagged.ts places it.
 * `kind` stays "main" everywhere except the inspection paths that genuinely
 * want the quarantined pool.
 */
function resolveStandaloneStorageFile(storagePath, kind = "main") {
	if (kind === "flagged") {
		return join(dirname(storagePath), STANDALONE_FLAGGED_ACCOUNTS_FILE_NAME);
	}
	return storagePath;
}

function describeSpecialFile(stat) {
	if (stat.isDirectory()) return "a directory";
	if (stat.isFIFO()) return "a named pipe (FIFO)";
	if (stat.isSocket()) return "a socket";
	if (stat.isCharacterDevice() || stat.isBlockDevice()) return "a device";
	return "a special file";
}

/**
 * Reading a FIFO, socket, or device as a config/storage file blocks the
 * process forever on open, and reading a directory just confuses the caller.
 * statSync follows symlinks so a link to a real file still reads fine; a
 * dangling link stats as ENOENT and the caller's normal missing-file path
 * handles it. Returns null for regular files and for unstat-able paths.
 */
function specialFileError(filePath) {
	let stat;
	try {
		stat = statSync(filePath);
	} catch {
		return null;
	}
	if (stat.isFile()) return null;
	return new Error(
		`${filePath} is ${describeSpecialFile(stat)}, not a regular file; refusing to read it as JSON.`,
	);
}

/**
 * `JSON.parse` errors on some engines embed a quoted excerpt of the raw file
 * (`Unexpected token 'x', "...<file bytes>..." is not valid JSON`). Account
 * files hold credentials, so quoted blobs and email-shaped text are stripped
 * out of the message before it is ever shown; the position/line/column tail
 * stays, which is the part that actually helps fix the file.
 */
function sanitizeJsonReadError(error) {
	return formatErrorForLog(error)
		.replace(/,?\s*"[^"\r\n]*"(?:\s*\.{3})?\s*is not valid JSON\b/i, "… is not valid JSON")
		.replace(/"[^"\r\n]{16,}"/g, '"…"')
		.replace(
			/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
			(match) => {
				const atIndex = match.indexOf("@");
				const tld = match.split(".").pop();
				return `${match.slice(0, Math.min(2, atIndex))}***@***.${tld}`;
			},
		);
}

/**
 * Every storage-read failure points at the same recovery direction the
 * plugin itself uses: the credential snapshots under `backups/` beside the
 * accounts file, or the in-conversation repair pass.
 */
const STORAGE_READ_REMEDIATION =
	"To recover, restore the newest codex-credential-snapshot-* file under the backups/ " +
	"directory beside the storage file, or run `codex-doctor`/`oc-codex-multi-auth doctor --fix`.";

function standaloneStorageError(message) {
	return `${message} ${STORAGE_READ_REMEDIATION}`;
}

/**
 * `codex-keychain migrate` renames the on-disk pool to
 * `<name>.migrated-to-keychain.<ts>` next to the original path. When the
 * resolved file is absent but such a sibling exists, the pool was not lost —
 * it moved into the OS keychain, and reporting "0 accounts" would hide that.
 */
async function findKeychainMigratedSibling(filePath) {
	const prefix = `${basename(filePath)}${KEYCHAIN_MIGRATION_MARKER}`;
	try {
		const names = await readdir(dirname(filePath));
		return names.find((name) => name.startsWith(prefix)) ?? null;
	} catch {
		return null;
	}
}

function keychainMigratedPoolError(filePath, backupName) {
	return (
		`${filePath} was migrated to the OS keychain; its JSON copy was renamed to ` +
		`${join(dirname(filePath), backupName)}. The authoritative account pool now lives in ` +
		"the keychain, so this file is a rollback artifact, not live storage. Restore it " +
		"with `codex-keychain rollback` inside OpenCode, or set CODEX_KEYCHAIN=1 so the " +
		"plugin reads the keychain copy."
	);
}

async function readStandaloneStorage(path, kind = "main") {
	const filePath = resolveStandaloneStorageFile(path, kind);
	// A `.migrated-to-keychain.<ts>` path spelled by hand is still readable:
	// it is a valid frozen V3 copy and read-only commands may inspect it.
	// Mutating commands refuse it via keychainSelectedFileError instead, so a
	// repair/warm/limits run can never clobber the rollback artifact. The
	// dangerous case is the auto-resolved path below - the primary file is
	// absent but a migrated sibling exists - which is handled in the ENOENT
	// branch so the migrated pool is reported rather than "0 accounts".
	const special = specialFileError(filePath);
	if (special) {
		return { storage: null, error: standaloneStorageError(special.message) };
	}
	try {
		const raw = await readFile(filePath, "utf-8");
		// The runtime load layer strips a BOM before parsing; mirror that so a
		// file the plugin accepts does not fail only in the CLI.
		const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
		// Shape validation, not just parse validation: a JSON array, scalar, or
		// object without an `accounts` array is unreadable by the plugin runtime
		// too (normalizeAccountStorage rejects it), so reporting it as a healthy
		// empty pool (exit 0, "No accounts configured") hides the corruption
		// from scripted callers that key on exit codes.
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return {
				storage: null,
				error: standaloneStorageError("Storage file must be a JSON object with an accounts array."),
			};
		}
		// Version handling mirrors normalizeAccountStorage in
		// lib/storage/normalize.ts: only v1 and v3 are readable, a finite
		// version above 3 is a newer-plugin file, and v2 has no migrator so it
		// is refused explicitly. Anything else (absent, string, fractional)
		// is unknown — surfaced as an error rather than read as a pool the
		// runtime itself would refuse to trust.
		const version = parsed.version;
		if (typeof version === "number" && Number.isFinite(version) && version > 3) {
			return {
				storage: null,
				error: standaloneStorageError(
					`Unsupported account storage schema version ${version}; this build supports up to version 3.`,
				),
			};
		}
		if (version === 2) {
			// Copy mirrors buildV2RejectionMessage in lib/storage/migrations.ts.
			return {
				storage: null,
				error: standaloneStorageError(
					"Unsupported account storage schema version 2; this plugin only ships " +
					"migrations for v1 and v3. V2 files were produced by an intermediate " +
					"4.x build that never documented its shape, so migrating blindly would " +
					"risk silent account corruption.",
				),
			};
		}
		if (version !== 1 && version !== 3) {
			const described = version === undefined ? "absent" : JSON.stringify(version);
			return {
				storage: null,
				error: standaloneStorageError(
					`Unknown account storage schema version ${described}; this build only reads versions 1 and 3.`,
				),
			};
		}
		if (!Array.isArray(parsed.accounts)) {
			return {
				storage: null,
				error: standaloneStorageError("Storage file must be a JSON object with an accounts array."),
			};
		}
		return {
			storage: normalizeStandaloneStorage(parsed),
			error: null,
		};
	} catch (error) {
		if (error?.code === "ENOENT") {
			// A missing file is a legitimate empty pool — unless the sibling
			// shows the pool was migrated to the keychain, which is a state
			// the JSON read path can never see.
			const migratedName = await findKeychainMigratedSibling(filePath);
			if (migratedName) {
				return { storage: null, error: keychainMigratedPoolError(filePath, migratedName) };
			}
			return { storage: null, error: null };
		}
		return {
			storage: null,
			error: standaloneStorageError(sanitizeJsonReadError(error)),
		};
	}
}

/**
 * The flagged (quarantined) pool obeys the same keychain routing as the main
 * store: with `CODEX_KEYCHAIN=1` a successful flagged save moves the pool into
 * the OS keychain and migrates the sibling file away, so reading only the
 * file reports zero flagged accounts while quarantined records still exist.
 * Load through the compiled storage layer — which is keychain-aware and
 * already pointed at the resolved pool — whenever the operator has not
 * selected an explicit file (a `--config` selection means the file IS the
 * pool; keychain stays suspended). Falls back to the direct file probe when
 * the Core build is missing, preserving the pre-keychain behavior.
 */
async function readStandaloneFlaggedPool(storagePath, parsed, resolution, env = process.env, options = {}) {
	if (!parsed.configPath && env.CODEX_KEYCHAIN === "1") {
		let storageMod = null;
		try {
			if (options.loadFlaggedRuntime) {
				[storageMod] = await options.loadFlaggedRuntime();
			} else {
				storageMod = await loadCoreRuntime("flagged pool inspection");
			}
		} catch (error) {
			// Only fall back for a missing Core build. Falling through after a
			// runtime failure could hide flagged accounts still in the keychain.
			const distProbe = options.distFlaggedRuntimePresent ?? isCoreRuntimePresent;
			if (distProbe()) {
				return { storage: null, error: formatErrorForLog(error) };
			}
		}
		if (storageMod) {
			try {
				pointStorageModuleAtResolution(storageMod, resolution);
				return { storage: (await storageMod.loadFlaggedAccounts()) ?? null, error: null };
			} catch (error) {
				return { storage: null, error: formatErrorForLog(error) };
			}
		}
	}
	return readStandaloneStorage(storagePath, "flagged");
}

function normalizeStandaloneIdentityPart(value) {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function sameStandaloneIdentity(left, right) {
	const normalizedLeft = normalizeStandaloneIdentityPart(left);
	const normalizedRight = normalizeStandaloneIdentityPart(right);
	return !!normalizedLeft && !!normalizedRight && normalizedLeft === normalizedRight;
}

function isStandaloneOrgTokenDuplicate(left, right) {
	const leftOrganizationId = normalizeStandaloneIdentityPart(left?.organizationId);
	const rightOrganizationId = normalizeStandaloneIdentityPart(right?.organizationId);
	if (leftOrganizationId && rightOrganizationId && leftOrganizationId !== rightOrganizationId) return false;
	const leftOrgLike = !!leftOrganizationId || left?.accountIdSource === "org";
	const rightOrgLike = !!rightOrganizationId || right?.accountIdSource === "org";
	const leftTokenLike = !leftOrganizationId && left?.accountIdSource === "token";
	const rightTokenLike = !rightOrganizationId && right?.accountIdSource === "token";
	if (!((leftOrgLike && rightTokenLike) || (rightOrgLike && leftTokenLike))) return false;
	return sameStandaloneIdentity(left?.email, right?.email) ||
		sameStandaloneIdentity(left?.refreshToken, right?.refreshToken);
}

function mergeStandaloneAccounts(target, source) {
	const targetOrgLike = !!normalizeStandaloneIdentityPart(target?.organizationId) || target?.accountIdSource === "org";
	const sourceOrgLike = !!normalizeStandaloneIdentityPart(source?.organizationId) || source?.accountIdSource === "org";
	if (targetOrgLike || !sourceOrgLike) {
		return {
			...source,
			...target,
			organizationId: target.organizationId ?? source.organizationId,
			accountId: target.accountId ?? source.accountId,
			accountIdSource: target.accountIdSource ?? source.accountIdSource,
			accountLabel: target.accountLabel ?? source.accountLabel,
			email: target.email ?? source.email,
		};
	}
	return mergeStandaloneAccounts(source, target);
}

// Mirror of `isStaleGeneratedAccountLabel` / `dropStaleGeneratedLabel` in
// lib/auth/token-utils.ts and lib/storage/normalize.ts. The standalone CLI
// reads the pool through this normalizer and never through the compiled
// `normalizeAccountStorage`, so without the mirror `status`, `list`, `health`,
// `doctor` and `dashboard` keep printing the org-derived label the plugin
// itself now drops - next to the account id, which is the identity the label
// was misnaming. The marker must hold this account's own id suffix so a name
// set with `codex-label` survives.
const GENERATED_LABEL_PATTERN = /\s\[id:[^\]]*\]$/;

function dropStaleStandaloneLabel(account) {
	const label = typeof account?.accountLabel === "string" ? account.accountLabel.trim() : "";
	const accountId = typeof account?.accountId === "string" ? account.accountId.trim() : "";
	if (!label || !accountId) return account;
	const marker = label.match(GENERATED_LABEL_PATTERN)?.[0];
	if (!marker) return account;
	const suffix = accountId.length > 6 ? accountId.slice(-6) : accountId;
	if (marker !== ` [id:${suffix}]`) return account;
	const next = { ...account };
	delete next.accountLabel;
	return next;
}

function normalizeStandaloneStorage(storage) {
	if (!Array.isArray(storage.accounts)) return storage;
	const accounts = [...storage.accounts];
	const removed = new Set();
	for (let i = 0; i < accounts.length; i += 1) {
		if (removed.has(i)) continue;
		for (let j = i + 1; j < accounts.length; j += 1) {
			if (removed.has(j) || !isStandaloneOrgTokenDuplicate(accounts[i], accounts[j])) continue;
			const leftOrgLike = !!normalizeStandaloneIdentityPart(accounts[i]?.organizationId) ||
				accounts[i]?.accountIdSource === "org";
			const targetIndex = leftOrgLike ? i : j;
			const sourceIndex = targetIndex === i ? j : i;
			accounts[targetIndex] = mergeStandaloneAccounts(accounts[targetIndex], accounts[sourceIndex]);
			removed.add(sourceIndex);
			if (sourceIndex === i) break;
		}
	}
	const normalizedAccounts = accounts
		.filter((_, index) => !removed.has(index))
		.map(dropStaleStandaloneLabel);
	return {
		...storage,
		accounts: normalizedAccounts,
		activeIndex: Math.max(0, Math.min(storage.activeIndex ?? 0, Math.max(0, normalizedAccounts.length - 1))),
	};
}

const MASKED_VALUE = "*****";
// The head/tail mask keeps eight characters, so it conceals nothing worth
// concealing below thirteen: `me@x.io` would print in full and `me@x.io12`
// all but its middle character. `doctor` output is what users paste into
// issues, so anything shorter is replaced outright instead. Input is trimmed
// first, or `" me@x.io "` clears the cutoff on padding alone and drops back
// into the partial mask.
const MASK_MIN_LENGTH = 13;

function maskValue(value, includeSensitive) {
	if (includeSensitive || typeof value !== "string") return value;
	const trimmed = value.trim();
	if (!trimmed) return trimmed;
	if (trimmed.length < MASK_MIN_LENGTH) return MASKED_VALUE;
	return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

// Six characters when the id is shown in full, matching what the
// in-conversation surfaces print as `id:`. Four when it is head/tail masked,
// which is the tail `maskValue` already discloses as `accountId` in the same
// payload, so the printed identity never reveals more of an id than the field
// beside it. Nothing at all when the id was too short for that mask: the
// `accountId` next to it is then `*****`, and four raw characters of a short
// id can be the whole id.
function accountIdSuffix(accountId, includeSensitive) {
	if (!accountId) return undefined;
	if (includeSensitive) {
		return accountId.length > 6 ? accountId.slice(-6) : accountId;
	}
	if (accountId.length < MASK_MIN_LENGTH) return undefined;
	return accountId.slice(-4);
}

// A member id is what tells two seats of one Business workspace apart, and no
// fixed-length tail always does it: member ids sharing a six-character tail
// were observed, and in a real nine-seat pool the ids are 67 characters with
// no shared tail at all, so growing a tail until it separates them prints most
// of the id in every row. The renderer below mirrors `resolveSeatRenderer` in
// lib/account-display.ts - a tail, else one window anchored where the ids first
// diverge, else short windows at each position where a pair first differs
// joined by `..`, else a hash prefix, each capped - and the id whole only if
// none of those separate them, which needs a 128-bit SHA-256 collision. The
// hash outcome is reachable, and it prints a value that cannot be matched
// against the id by eye.
const STANDALONE_SEAT_MAX_LENGTH = 12;
const STANDALONE_SEAT_HASH_LENGTHS = [8, 12, 16, 24, 32];
const STANDALONE_SEAT_WINDOW_SEPARATOR = "..";

function seatIsDisclosable(accountUserId, includeSensitive) {
	if (!accountUserId) return false;
	return includeSensitive || accountUserId.length >= MASK_MIN_LENGTH;
}

function seatTail(accountUserId, length) {
	return accountUserId.length > length ? accountUserId.slice(-length) : accountUserId;
}

function seatWindow(accountUserId, start, length) {
	if (accountUserId.length <= length) return accountUserId;
	const begin = Math.max(0, Math.min(start, accountUserId.length - length));
	return accountUserId.slice(begin, begin + length);
}

function seatCommonPrefixLength(values) {
	const [first] = values;
	if (first === undefined) return 0;
	let shared = first.length;
	for (const value of values) {
		let index = 0;
		while (index < shared && index < value.length && first[index] === value[index]) {
			index += 1;
		}
		shared = index;
		if (shared === 0) break;
	}
	return shared;
}

function seatFirstDivergence(left, right) {
	const limit = Math.min(left.length, right.length);
	let index = 0;
	while (index < limit && left[index] === right[index]) index += 1;
	return index;
}

// For every pair, the first index at which that pair differs - not every index
// where the ids disagree, which across a handful of random-looking ids is
// nearly all of them and localizes nothing.
function seatDivergenceAnchors(values) {
	const anchors = new Set();
	for (let left = 0; left < values.length; left += 1) {
		for (let right = left + 1; right < values.length; right += 1) {
			anchors.add(seatFirstDivergence(values[left], values[right]));
		}
	}
	return [...anchors].sort((left, right) => left - right);
}

function seatAnchorWindowStarts(anchors, width) {
	const starts = [];
	for (const anchor of anchors) {
		const last = starts[starts.length - 1];
		if (last !== undefined && anchor < last + width) continue;
		starts.push(anchor);
	}
	return starts;
}

function resolveStandaloneSeatRenderer(accountUserIds, includeSensitive) {
	// Starts at the length the mask above allows, so masked output widens only
	// when leaving it short would print a lie.
	const base = includeSensitive ? 6 : 4;
	const distinct = [];
	const seen = new Set();
	for (const accountUserId of accountUserIds) {
		if (!seatIsDisclosable(accountUserId, includeSensitive)) continue;
		if (seen.has(accountUserId)) continue;
		seen.add(accountUserId);
		distinct.push(accountUserId);
	}
	const atBase = (accountUserId) => seatTail(accountUserId, base);
	if (distinct.length <= 1) return atBase;

	const separates = (render) => new Set(distinct.map(render)).size === distinct.length;

	for (let length = base; length <= STANDALONE_SEAT_MAX_LENGTH; length += 1) {
		const render = (accountUserId) => seatTail(accountUserId, length);
		if (separates(render)) return render;
	}
	const start = seatCommonPrefixLength(distinct);
	for (let length = base; length <= STANDALONE_SEAT_MAX_LENGTH; length += 1) {
		const render = (accountUserId) => seatWindow(accountUserId, start, length);
		if (separates(render)) return render;
	}
	const anchors = seatDivergenceAnchors(distinct);
	for (let width = 2; width <= STANDALONE_SEAT_MAX_LENGTH; width += 1) {
		const starts = seatAnchorWindowStarts(anchors, width);
		const rendered =
			starts.length * width + (starts.length - 1) * STANDALONE_SEAT_WINDOW_SEPARATOR.length;
		// Skipped, not abandoned: a wider window can span two nearby anchors
		// that needed one window each, so the cost falls as the window count
		// does. Mirrors `resolveSeatRenderer` in lib/account-display.ts, where
		// the measured counter-example is written out.
		if (rendered > STANDALONE_SEAT_MAX_LENGTH) continue;
		const render = (accountUserId) =>
			starts
				.map((windowStart) => accountUserId.slice(windowStart, windowStart + width))
				.join(STANDALONE_SEAT_WINDOW_SEPARATOR);
		if (separates(render)) return render;
	}
	for (const length of STANDALONE_SEAT_HASH_LENGTHS) {
		const render = (accountUserId) => createHash("sha256").update(accountUserId).digest("hex").slice(0, length);
		if (separates(render)) return render;
	}
	return (accountUserId) => accountUserId;
}

function summarizeStandaloneAccounts(storage, includeSensitive, tag) {
	const accounts = Array.isArray(storage?.accounts) ? storage.accounts : [];
	const normalizedTag = typeof tag === "string" ? tag.trim().toLowerCase() : "";
	const entries = accounts
		.map((account, index) => ({ account, index }))
		.filter(({ account }) => !normalizedTag ||
			(Array.isArray(account?.accountTags) &&
				account.accountTags.some((entry) => String(entry).toLowerCase() === normalizedTag)));
	const renderSeat = resolveStandaloneSeatRenderer(
		entries.map(({ account }) =>
			(typeof account?.accountUserId === "string" ? account.accountUserId.trim() : "") || undefined,
		),
		includeSensitive,
	);
	return entries
		.map(({ account, index }) => {
			const trimmedId =
				typeof account?.accountId === "string" ? account.accountId.trim() : "";
			const accountId = trimmedId || undefined;
			// Members of one Business workspace share `accountId`, so the seat is
			// what tells them apart. It is carried masked next to its suffix for
			// the same reason `accountId` is: so the printed `seat:` discloses no
			// more of an id than the field beside it unless telling two seats
			// apart requires it.
			const trimmedUserId =
				typeof account?.accountUserId === "string" ? account.accountUserId.trim() : "";
			const accountUserId = trimmedUserId || undefined;
			return {
				index,
				label: account?.accountLabel ?? `Account ${index + 1}`,
				email: maskValue(account?.email, includeSensitive),
				accountId: maskValue(accountId, includeSensitive),
				idSuffix: accountIdSuffix(accountId, includeSensitive),
				accountUserId: maskValue(accountUserId, includeSensitive),
				seatSuffix: seatIsDisclosable(accountUserId, includeSensitive)
					? renderSeat(accountUserId)
					: undefined,
				accountIdSource: account?.accountIdSource,
				enabled: account?.enabled !== false,
				hasRefreshToken: typeof account?.refreshToken === "string" && account.refreshToken.length > 0,
				hasAccessToken: typeof account?.accessToken === "string" && account.accessToken.length > 0,
				expiresAt: account?.expiresAt,
				expired: typeof account?.expiresAt === "number" ? account.expiresAt <= Date.now() : undefined,
				tags: Array.isArray(account?.accountTags) ? account.accountTags : [],
				note: account?.accountNote,
				rateLimitResetTimes: account?.rateLimitResetTimes ?? {},
				quotaExhaustedUntil: account?.quotaExhaustedUntil,
			};
		});
}

function printStandaloneResult(command, payload, json) {
	if (json) {
		// --json output is the stdout contract: one parseable payload, and
		// nothing else. Even a failure stays inside the JSON (callers read the
		// `error` field and the nonzero exit code).
		console.log(JSON.stringify(payload, null, 2));
		return;
	}
	console.log(`oc-codex-multi-auth ${command}`);
	if (payload.message) console.log(payload.message);
	console.log(`Storage: ${payload.storagePath}`);
	console.log(`Accounts: ${payload.totalAccounts}`);
	if (Array.isArray(payload.accounts)) {
		for (const account of payload.accounts) {
			const identity = [
				account.email,
				account.idSuffix ? `id:${account.idSuffix}` : undefined,
				account.seatSuffix ? `seat:${account.seatSuffix}` : undefined,
			]
				.filter(Boolean)
				.join(", ");
			const name = identity ? `${account.label} (${identity})` : account.label;
			console.log(`- [${account.index}] ${name} enabled=${account.enabled} refresh=${account.hasRefreshToken} access=${account.hasAccessToken}`);
		}
	}
	// Failure and repair diagnostics go to stderr so `status 2>/dev/null`
	// stays a clean report and `… | jq` never ingests an "Error:" line.
	if (payload.warning) console.error(`Warning: ${payload.warning}`);
	if (payload.error) console.error(`Error: ${payload.error}`);
	if (payload.flagged) {
		console.log(`Flagged: ${payload.flagged.totalAccounts} account(s) in ${payload.flagged.storagePath}`);
		if (payload.flagged.error) console.error(`Flagged pool error: ${payload.flagged.error}`);
	}
	for (const fix of payload.appliedFixes ?? []) console.log(`Fixed: ${fix}`);
	for (const error of payload.fixErrors ?? []) console.error(`Repair failed: ${error}`);
	if (payload.nextAction) console.log(`Next: ${payload.nextAction}`);
}

/**
 * Import the compiled Core runtime used by the in-conversation tools. The
 * package self-reference resolves this Core installation, not the caller's cwd.
 */
async function loadCoreRuntime(label) {
	try {
		return await import("@ads/oc-codex-multi-auth-core");
	} catch (error) {
		throw new Error(
			`Could not load ${label} runtime from Codex Core. Build the workspace first (npm run build). Cause: ${formatErrorForLog(error)}`,
		);
	}
}

function isCoreRuntimePresent() {
	try {
		return existsSync(new URL(import.meta.resolve("@ads/oc-codex-multi-auth-core")));
	} catch (error) {
		// An invalid package/export is not a missing build; preserve its error.
		return error?.code !== "ERR_MODULE_NOT_FOUND";
	}
}

/**
 * Mirror of the doctor-path contract: when the operator names a file, that
 * file - not the OS keychain - is the pool. `CODEX_KEYCHAIN` stays "0" for the
 * duration so the compiled storage layer cannot reroute reads/writes to the
 * global keychain entry behind the selected file's back.
 */
function suspendKeychainForSelectedFile(parsed) {
	if (!parsed.configPath) return null;
	const previous = process.env.CODEX_KEYCHAIN;
	process.env.CODEX_KEYCHAIN = "0";
	return () => {
		if (previous === undefined) delete process.env.CODEX_KEYCHAIN;
		else process.env.CODEX_KEYCHAIN = previous;
	};
}

const KEYCHAIN_MIGRATION_MARKER = ".migrated-to-keychain.";

/**
 * `codex-keychain migrate` renames the on-disk pool to
 * `<path>.migrated-to-keychain.<ts>` as a rollback artifact. A selected file
 * spelled that way is a frozen backup, not the live pool: reading it misleads
 * (the authoritative copy is in the keychain) and persisting to it would
 * quietly rename/overwrite a user's rollback file.
 */
function isKeychainMigratedBackupPath(filePath) {
	return basename(filePath).includes(KEYCHAIN_MIGRATION_MARKER);
}

function keychainSelectedFileError(parsed) {
	if (!parsed.configPath) return null;
	if (!isKeychainMigratedBackupPath(parsed.configPath)) return null;
	return (
		`${resolve(parsed.configPath)} is a keychain-migration backup (${KEYCHAIN_MIGRATION_MARKER} suffix); ` +
		"refusing to treat it as the live account pool. Restore it through the codex-keychain rollback flow instead."
	);
}

/**
 * Aim the compiled storage module at the resolved pool. A project scope goes
 * through `setStoragePath` so the runtime derives the same per-project file -
 * and project-scoped keychain keys / global seeding - as the plugin; explicit
 * and global selections keep the previous direct-path behavior.
 */
function pointStorageModuleAtResolution(storageMod, resolution) {
	if (
		resolution.scope === "project" &&
		resolution.projectRoot &&
		typeof storageMod.setStoragePath === "function"
	) {
		storageMod.setStoragePath(resolution.projectRoot);
		return;
	}
	storageMod.setStoragePathDirect(resolution.storagePath);
}

export async function runWarmCommand(parsed, options = {}) {
	const restoreKeychain = suspendKeychainForSelectedFile(parsed);
	try {
		return await runWarmCommandInner(parsed, options);
	} finally {
		restoreKeychain?.();
	}
}

async function runWarmCommandInner(parsed, options = {}) {
	const { env = process.env } = options;
	const resolution = resolveStandaloneStorage(parsed, env, options.projectDir);
	const storagePath = resolution.storagePath;

	const selectedFileError = keychainSelectedFileError(parsed);
	if (selectedFileError) {
		const payload = { command: "warm", storagePath, storageScope: resolution.scope, error: selectedFileError };
		printWarmResult(payload, parsed.json);
		return { exitCode: 1, action: "warm", storagePath, storageScope: resolution.scope };
	}

	let core;
	let runtime = {};
	try {
		if (options.loadWarmRuntime) {
			runtime = await options.loadWarmRuntime(env);
		} else {
			core = await loadCoreRuntime("warm");
			// The CLI owns termination: Ctrl+C must abort the warm run rather
			// than wait for it to drain. Token refreshes register the shutdown handler.
			core.setShutdownOwnsProcess(true);
		}
	} catch (error) {
		const payload = { command: "warm", storagePath, storageScope: resolution.scope, error: formatErrorForLog(error) };
		printWarmResult(payload, parsed.json);
		return { exitCode: 1, action: "warm", storagePath, storageScope: resolution.scope };
	}

	const {
		storageMod = core,
		usageMod = core,
		warmReqMod = core,
		warmMod = core,
		recoveryMod = core,
		loggerMod = core,
	} = runtime;
	// Refresh and upstream failure text can carry raw response bodies —
	// bearer tokens, emails, JWTs. `limits` already routes those through the
	// logger's maskString; warm must do the same for every detail/error field
	// that can contain upstream text.
	const maskDetail = (value) => {
		const text = formatErrorForLog(value);
		return typeof loggerMod?.maskString === "function" ? loggerMod.maskString(text) : text;
	};
	// Point dist storage at the resolved accounts file so a refreshed token is
	// persisted to the SAME file the rest of the toolchain reads.
	pointStorageModuleAtResolution(storageMod, resolution);

	let storage = null;
	try {
		storage = await storageMod.loadAccounts();
	} catch (error) {
		// Typed storage errors (e.g. UNSUPPORTED_SCHEMA_VERSION) carry the
		// upgrade hint; surface them rather than crashing the CLI.
		const rendered = maskDetail(error);
		// StorageError.message already embeds its hint — do not print it twice.
		const hint = error && typeof error.hint === "string" && !rendered.includes(error.hint) ? ` ${error.hint}` : "";
		const payload = { command: "warm", storagePath, storageScope: resolution.scope, error: `${rendered}${hint}` };
		printWarmResult(payload, parsed.json);
		return { exitCode: 1, action: "warm", storagePath, storageScope: resolution.scope };
	}
	const accounts = Array.isArray(storage?.accounts) ? storage.accounts : [];
	if (accounts.length === 0) {
		// `loadAccounts` swallows parse/IO errors and returns null. Probe the
		// file so a corrupt storage fails like `status`/`doctor` do (exit 1)
		// instead of reporting a healthy empty pool. ENOENT stays a silent
		// empty pool: a missing file legitimately means no accounts yet.
		const probe = await readStandaloneStorage(storagePath);
		if (probe.error) {
			const payload = { command: "warm", storagePath, storageScope: resolution.scope, error: probe.error };
			printWarmResult(payload, parsed.json);
			return { exitCode: 1, action: "warm", storagePath, storageScope: resolution.scope };
		}
		const payload = {
			command: "warm",
			storagePath,
			storageScope: resolution.scope,
			totalAccounts: 0,
			warmed: 0,
			blocksCleared: 0,
			failed: 0,
			skipped: 0,
			results: [],
			message: "No accounts configured.",
			nextAction: "Run opencode auth login.",
		};
		printWarmResult(payload, parsed.json);
		return { exitCode: 0, action: "warm", storagePath, storageScope: resolution.scope };
	}

	// Same adapter as lib/tools/codex-warm.ts createWarmOne: refresh → resolve
	// account id → open the usage window; map an exhausted (quota-429) account
	// to a failure so it is not reported as warmed.
	const succeeded = [];
	const warmOne = async (account) => {
		const snapshot = { ...account, rateLimitResetTimes: { ...account.rateLimitResetTimes } };
		const { accessToken } = await usageMod.ensureCodexUsageAccessToken({ storage, account });
		const accountId = usageMod.resolveCodexUsageAccountId({ account, accessToken });
		if (!accountId) {
			return { status: "failed", detail: "could not resolve account id (re-login may be required)" };
		}
		const result = await warmReqMod.warmAccountWindow({
			accountId,
			accessToken,
			organizationId: account.organizationId,
		});
		if (result.status === "exhausted") {
			return { status: "failed", detail: maskDetail(result.detail ?? "quota/usage limit reached") };
		}
		if (!result.rateLimited && result.model) succeeded.push({
			account: { ...snapshot, refreshToken: account.refreshToken }, model: result.model, accessToken,
		});
		return { status: "warmed" };
	};

	const summary = await warmMod.warmAccounts(accounts, warmOne);
	let blocksCleared = 0;
	let blockClearError;
	for (const observation of succeeded) {
		let changed = false;
		try {
			const completed = await recoveryMod.recoverWarmedAccount(observation, () => { changed = true; });
			changed = completed || changed;
		} catch {
			blockClearError = "Failed to clear local blocks; warm results are unchanged.";
		}
		if (changed) blocksCleared++;
	}
	const payload = {
		command: "warm",
		blocksCleared,
		blockClearError,
		storagePath,
		storageScope: resolution.scope,
		totalAccounts: summary.total,
		warmed: summary.warmedCount,
		failed: summary.failedCount,
		skipped: summary.skippedCount,
		results: summary.results.map((r) => ({
			index: r.index,
			email: maskValue(accounts[r.index]?.email, parsed.includeSensitive),
			status: r.status,
			// warmOne failures can embed an upstream error body — mask it the
			// same way `limits` masks refresh errors before it reaches output.
			detail: r.detail === undefined ? undefined : maskDetail(r.detail),
		})),
	};
	printWarmResult(payload, parsed.json);
	return { exitCode: summary.failedCount > 0 ? 1 : 0, action: "warm", storagePath, storageScope: resolution.scope };
}

function printWarmResult(payload, json) {
	if (json) {
		console.log(JSON.stringify(payload, null, 2));
		return;
	}
	console.log(`oc-codex-multi-auth warm`);
	if (payload.message) console.log(payload.message);
	console.log(`Storage: ${payload.storagePath}`);
	if (payload.error) {
		console.error(`Error: ${payload.error}`);
		return;
	}
	console.log(`Accounts: ${payload.totalAccounts}`);
	for (const r of payload.results ?? []) {
		const label = r.email ? `[${r.index}] ${r.email}` : `[${r.index}]`;
		const detail = r.detail ? ` — ${r.detail}` : "";
		console.log(`- ${label}: ${r.status}${detail}`);
	}
	console.log(`Summary: ${payload.warmed} warmed, ${payload.failed} failed, ${payload.skipped} skipped`);
	console.log(`Blocks cleared: ${payload.blocksCleared ?? 0}`);
	if (payload.blockClearError) console.error(payload.blockClearError);
	if (payload.nextAction) console.log(`Next: ${payload.nextAction}`);
}

/**
 * `limits` — show 5-hour and weekly Codex usage per account (#209).
 *
 * Reports the plugin's own last reading of each account by default, and reads
 * an account live only when the plugin holds none for it or under
 * `--refresh`. A live read goes through the compiled `codex-usage` runtime, so
 * the CLI reports the same windows as the in-conversation `codex-limits`
 * tool. The locally persisted
 * `rateLimitResetTimes` is carried in the payload as well: it is the only
 * rate-limit state available for an account whose live fetch fails, and
 * `--json` consumers of the previous behavior still find the field.
 */
export async function runLimitsCommand(parsed, options = {}) {
	const restoreKeychain = suspendKeychainForSelectedFile(parsed);
	try {
		return await runLimitsCommandInner(parsed, options);
	} finally {
		restoreKeychain?.();
	}
}

async function runLimitsCommandInner(parsed, options = {}) {
	const { env = process.env } = options;
	const resolution = resolveStandaloneStorage(parsed, env, options.projectDir);
	const storagePath = resolution.storagePath;

	const selectedFileError = keychainSelectedFileError(parsed);
	if (selectedFileError) {
		const payload = { command: "limits", storagePath, storageScope: resolution.scope, error: selectedFileError };
		printLimitsResult(payload, parsed.json);
		return { exitCode: 1, action: "limits", storagePath, storageScope: resolution.scope };
	}

	let core;
	let runtime = {};
	try {
		if (options.loadLimitsRuntime) {
			runtime = await options.loadLimitsRuntime(env);
		} else {
			core = await loadCoreRuntime("limits");
			// Fetching usage can refresh a token, so the CLI owns termination as in warm.
			core.setShutdownOwnsProcess(true);
		}
	} catch (error) {
		const payload = { command: "limits", storagePath, storageScope: resolution.scope, error: formatErrorForLog(error) };
		printLimitsResult(payload, parsed.json);
		return { exitCode: 1, action: "limits", storagePath, storageScope: resolution.scope };
	}

	const {
		storageMod = core,
		usageMod = core,
		loggerMod = core,
		configMod = core,
		planMod = core,
		planTierMod = core,
		quotaCacheMod = core,
		quotaOverviewMod = core,
		themeMod = core,
	} = runtime;
	const pluginConfig = configMod.loadPluginConfig();
	const quotaDisplay = configMod.getQuotaDisplay(pluginConfig);
	const configuredSort = configMod.getLimitsSort?.(pluginConfig) ?? { by: "account", direction: "asc" };
	const sort = {
		by: parsed.sort ?? configuredSort.by,
		direction: parsed.direction ?? configuredSort.direction,
	};
	const render = {
		usageMod,
		quotaDisplay,
		color: !parsed.json && (themeMod?.shouldUseColor?.(process.stdout, env) ?? false),
	};
	const planNameOf = (planType) =>
		planTierMod?.formatPlanType?.(planType) ?? (typeof planType === "string" ? planType : null);
	// The badge is decoration; the report is the point. A runtime that arrived
	// without the plan module drops the `(5x)` rather than failing the account
	// it was attached to - the per-account catch below would otherwise turn one
	// missing module into an "Error:" line against every account in the pool.
	const planMultiplierOf = (planType) =>
		planMod?.formatPlanMultiplier?.(planType) ?? null;
	// Point dist storage at the resolved accounts file so a refreshed token is
	// persisted to the SAME file the rest of the toolchain reads.
	pointStorageModuleAtResolution(storageMod, resolution);

	let storage = null;
	try {
		storage = await storageMod.loadAccounts();
	} catch (error) {
		// Typed storage errors (e.g. UNSUPPORTED_SCHEMA_VERSION) carry the
		// upgrade hint; surface them rather than crashing the CLI.
		const rendered = formatErrorForLog(error);
		// StorageError.message already embeds its hint — do not print it twice.
		const hint = error && typeof error.hint === "string" && !rendered.includes(error.hint) ? ` ${error.hint}` : "";
		const payload = { command: "limits", storagePath, storageScope: resolution.scope, error: `${rendered}${hint}` };
		printLimitsResult(payload, parsed.json);
		return { exitCode: 1, action: "limits", storagePath, storageScope: resolution.scope };
	}
	const accounts = Array.isArray(storage?.accounts) ? storage.accounts : [];
	if (accounts.length === 0) {
		// Same probe contract as `warm`: a corrupt file exits 1 like
		// `status`/`doctor`; a missing file stays a silent empty pool.
		const probe = await readStandaloneStorage(storagePath);
		if (probe.error) {
			const payload = { command: "limits", storagePath, storageScope: resolution.scope, error: probe.error };
			printLimitsResult(payload, parsed.json);
			return { exitCode: 1, action: "limits", storagePath, storageScope: resolution.scope };
		}
		const payload = {
			command: "limits",
			storagePath,
			storageScope: resolution.scope,
			totalAccounts: 0,
			// Same shape as a populated pool: `null` when nothing is readable.
			pool: null,
			poolSummary: null,
			readings: null,
			sort,
			accounts: [],
			message: "No accounts configured.",
			nextAction: "Run opencode auth login.",
		};
		printLimitsResult(payload, parsed.json);
		return { exitCode: 0, action: "limits", storagePath, storageScope: resolution.scope };
	}

	// Same workspace dedupe the codex-limits tool applies, so two entries for one
	// workspace are not billed and printed twice.
	const indices = usageMod.deduplicateUsageAccountIndices(storage);
	// `--tag` must gate which accounts are contacted at all, not just which are
	// printed: an untagged account would otherwise be billed a usage fetch and
	// could have its refreshed credentials persisted.
	const normalizedTag =
		typeof parsed.tag === "string" ? parsed.tag.trim().toLowerCase() : "";
	const stateDir = resolveOpenCodeStateDir(env);
	const now = Date.now();
	// The plugin already polls every account's usage for the pool status line
	// and keeps the result on disk. Reading that instead of asking upstream
	// again is what makes this report instant, and it spares a large pool a
	// burst of usage requests. `--refresh` still reads every account live.
	const previous = await readPluginQuotaReadings(quotaCacheMod, quotaOverviewMod, stateDir);
	const cached = parsed.refresh ? undefined : previous;
	const results = [];
	// Only accounts that answered contribute to the pool total. An account that
	// failed to report is left out entirely rather than counted as full or as
	// empty, since either would state capacity nobody measured.
	const poolMembers = [];
	const sortKeys = new Map();
	const entryAccounts = new Map();
	const entryWorkspaceIds = new Map();
	const liveOverviewAccounts = [];
	let failedCount = 0;

	const readLive = async (account, index, entry) => {
		const { accessToken } = await usageMod.ensureCodexUsageAccessToken({ storage, account });
		const accountId = usageMod.resolveCodexUsageAccountId({ account, accessToken });
		if (!accountId) {
			throw new Error("could not resolve account id (re-login may be required)");
		}
		entryWorkspaceIds.set(entry, accountId);
		const usage = usageMod.parseCodexUsagePayload(
			await usageMod.fetchCodexUsage({
				accountId,
				accessToken,
				organizationId: account.organizationId,
				normalizeAccountErrors: true,
			}),
			quotaDisplay,
		);
		const quotaExhaustedResetAtMs = usageMod.getUsageQuotaExhaustedResetAtMs([
			usage.primary,
			usage.secondary,
		]);
		if (quotaExhaustedResetAtMs !== undefined) {
			try {
				await usageMod.persistUsageQuotaExhaustion(account, quotaExhaustedResetAtMs);
			} catch (error) {
				loggerMod.logWarn(
					`[${CLI_PACKAGE_NAME}] Failed to persist exhausted usage quota: ${formatErrorForLog(error)}`,
				);
			}
		}
		if (usageMod.isUsageQuotaRecovered([usage.primary, usage.secondary])) {
			try {
				await usageMod.persistUsageQuotaRecovery(account);
			} catch {
				loggerMod.logWarn("Failed to persist recovered usage quota");
			}
		}
		const overviewAccount = quotaOverviewMod?.toOverviewAccount?.({
			// Taken after the fetch: a refresh above rotates the token the
			// fingerprint is derived from.
			fingerprint: usageMod.createUsageAccountFingerprint(account),
			index: index + 1,
			usage,
			email: account.email,
			label: account.accountLabel,
		});
		if (overviewAccount) liveOverviewAccounts.push({ ...overviewAccount, fetchedAt: now });
		return {
			source: "live",
			readAt: now,
			planType: usage.planType,
			windows: [usage.primary, usage.secondary],
			limits: usage.limits,
			// Only a balance there is to spend, in the raw form `codex-limits`
			// already emits - display grouping stays out of the JSON field.
			credits: usageMod.spendableUsageCreditsValue
				? usageMod.spendableUsageCreditsValue(usage.creditsBalance)
				: usage.credits,
			// Raw counts stay in `resetCredits` and the rendered line lives in
			// its own field: embedding the English summary inside the counts
			// object would make `--json` consumers parse presentation text to
			// reach a number that is already beside it.
			resetCredits: usage.resetCredits,
			resetCreditsSummary: usage.resetCredits
				? usageMod.formatResetCredits(usage.resetCredits)
				: null,
		};
	};

	for (const index of indices) {
		const account = accounts[index];
		if (!account) continue;
		if (
			normalizedTag &&
			!(
				Array.isArray(account.accountTags) &&
				account.accountTags.some((entry) => String(entry).toLowerCase() === normalizedTag)
			)
		) {
			continue;
		}
		const entry = {
			index,
			label: account.accountLabel ?? `Account ${index + 1}`,
			email: maskValue(account.email, parsed.includeSensitive),
			rateLimitResetTimes: account.rateLimitResetTimes ?? {},
			quotaExhaustedUntil: account.quotaExhaustedUntil,
		};
		entryAccounts.set(entry, account);
		entryWorkspaceIds.set(entry, account.accountId);
		try {
			// An account the plugin has no reading for (added since its last
			// poll, or a different pool than the one it polled) is read live
			// rather than left blank.
			const cachedAccount = cached && findPluginQuotaReading(cached, account, usageMod);
			const reading = cachedAccount
				? toCachedLimitsReading(cachedAccount, usageMod, quotaDisplay)
				: await readLive(account, index, entry);
			const failure = cachedAccount && readPluginQuotaFailure(cachedAccount.account, account, now);
			if (failure) {
				// Its figures are last known, not capacity it can spend now.
				entry.readFailure = failure;
				failedCount += 1;
			} else {
				poolMembers.push({
					planType: reading.planType,
					primary: reading.windows[0] ?? {},
					secondary: reading.windows[1] ?? {},
				});
			}
			sortKeys.set(entry, readLimitsSortKeys(usageMod, reading.windows));
			entry.source = reading.source;
			entry.readAt = reading.readAt;
			entry.planType = reading.planType;
			entry.planName = planNameOf(reading.planType);
			entry.planMultiplier = planMultiplierOf(reading.planType);
			entry.credits = reading.credits;
			entry.resetCredits = reading.resetCredits;
			entry.resetCreditsSummary = reading.resetCreditsSummary;
			entry.limits = reading.limits;
		} catch (error) {
			// `ensureCodexUsageAccessToken` can surface a raw OAuth refresh
			// response, so the message is redacted through the logger's token
			// patterns before it reaches stdout, JSON output, or CI logs.
			// Truncation alone does not protect bearer/JWT/refresh-token material.
			entry.error = loggerMod.maskString(
				usageMod.summarizeCodexErrorMessage?.(formatErrorForLog(error)) ?? formatErrorForLog(error).slice(0, 160),
			);
			failedCount += 1;
		}
		results.push(entry);
	}

	await attachWorkspaceNames({
		results,
		entryAccounts,
		entryWorkspaceIds,
		stateDir,
		refresh: parsed.refresh,
		lookup: async (account, readLive) => {
			// An account reported from the plugin's readings is not worth a
			// token refresh just to name it: only a stored token still valid
			// is used, and the name waits for a run that reads it live.
			const accessToken = readLive
				? (await usageMod.ensureCodexUsageAccessToken({ storage, account })).accessToken
				: typeof account.accessToken === "string" && account.expiresAt > Date.now()
					? account.accessToken
					: undefined;
			if (!accessToken) return undefined;
			const accountId = usageMod.resolveCodexUsageAccountId({ account, accessToken });
			if (!accountId) throw new Error("could not resolve account id");
			return usageMod.fetchCodexWorkspaceNames({
				accountId,
				accessToken,
				organizationId: account.organizationId,
				timeoutMs: WORKSPACE_NAME_LOOKUP_TIMEOUT_MS,
			});
		},
		warn: (message) => loggerMod.logWarn(`[${CLI_PACKAGE_NAME}] ${loggerMod.maskString(message)}`),
	});

	// Hand a full live read back to the plugin, so its status line and the next
	// `limits` see it too. Only a read of the plugin's own pool qualifies: a
	// `--tag` subset would drop every other account from the snapshot, and a
	// `--config-path` store is not the pool the status line describes.
	const allLive = results.every((entry) => entry.source !== "cache");
	if (!normalizedTag && !parsed.configPath && allLive && liveOverviewAccounts.length > 0) {
		try {
			await writePluginQuotaReadings({
				quotaCacheMod,
				stateDir,
				now,
				live: liveOverviewAccounts,
				previous,
				pool: indices.map((index) => ({ index, account: accounts[index] })).filter(({ account }) => account),
				usageMod,
			});
		} catch (error) {
			loggerMod.logWarn(
				`[${CLI_PACKAGE_NAME}] Failed to cache the pool quota snapshot: ${formatErrorForLog(error)}`,
			);
		}
	}

	const cachedEntries = results.filter((entry) => entry.source === "cache");
	const readings = results.some((entry) => entry.source)
		? {
			source: cachedEntries.length === 0
				? "live"
				: cachedEntries.length === results.filter((entry) => entry.source).length
					? "cache"
					: "mixed",
			// The newest reading names the report; any account read at another
			// moment carries its own time.
			readAt: cachedEntries.length === 0
				? now
				: Math.max(...cachedEntries.map((entry) => entry.readAt)),
		}
		: null;
	const pool = usageMod.summarizeUsagePool(poolMembers);
	const payload = {
		command: "limits",
		storagePath,
		storageScope: resolution.scope,
		totalAccounts: accounts.length,
		shownAccounts: results.length,
		// Both percentages are stated so a consumer never has to know which way
		// `quotaDisplay` was pointing to read them.
		pool: pool
			? {
				leftPercent: pool.leftPercent,
				usedPercent: 100 - pool.leftPercent,
				allotment: pool.allotment,
				countedAccounts: pool.countedAccounts,
			}
			: null,
		poolSummary: pool
			? usageMod.formatUsagePoolSummary(pool, quotaDisplay)
			: null,
		readings,
		sort,
		accounts: sortLimitsEntries(results, sortKeys, sort),
	};
	printLimitsResult(payload, parsed.json, render);
	return { exitCode: failedCount > 0 ? 1 : 0, action: "limits", storagePath, storageScope: resolution.scope };
}

/** Where OpenCode keeps its state, and so where the plugin's quota caches live. */
function resolveOpenCodeStateDir(env) {
	const explicit = env.OPENCODE_STATE_DIR?.trim();
	if (explicit) return explicit;
	const stateHome = env.XDG_STATE_HOME?.trim() || join(resolveHomeDirectory(env), ".local", "state");
	return join(stateHome, "opencode");
}

/**
 * The plugin's last reading of the pool: the snapshot its status line polls,
 * with the request path's newer reading of the serving account folded in.
 */
async function readPluginQuotaReadings(quotaCacheMod, quotaOverviewMod, stateDir) {
	if (!quotaCacheMod?.readTuiQuotaOverviewSnapshot) return undefined;
	const raw = await quotaCacheMod.readTuiQuotaOverviewSnapshot(
		quotaCacheMod.getTuiQuotaOverviewCachePath(stateDir),
	);
	if (!raw) return undefined;
	const latest = await quotaCacheMod.readTuiQuotaSnapshot(
		quotaCacheMod.getTuiQuotaCachePath(stateDir),
	);
	const snapshot = quotaOverviewMod?.mergeOverviewWithLatestAccount?.(raw, latest) ?? raw;
	return { raw, snapshot };
}

/**
 * Pair an account with its entry in a plugin snapshot, by the credential
 * fingerprint alone. Pool position and email do not identify an account: one
 * email can hold a personal account and several workspace seats, so a looser
 * match could report one seat's quota as another's. An account whose token
 * has rotated since the plugin's poll is simply read live.
 */
function findPluginQuotaEntry(snapshot, account, usageMod) {
	const fingerprint = usageMod.createUsageAccountFingerprint(account);
	return snapshot.accounts.find((candidate) => candidate.fingerprint === fingerprint);
}

function findPluginQuotaReading(readings, account, usageMod) {
	const found = findPluginQuotaEntry(readings.snapshot, account, usageMod);
	if (!found) return undefined;
	return { account: found, readAt: found.fetchedAt ?? readings.snapshot.fetchedAt };
}

/**
 * What the plugin last knew had gone wrong with an account, from state it
 * already holds - nothing here asks upstream. The poller keeps a failing
 * account's last good reading and records when dead credentials made the reads
 * fail; the request path marks an account whose credentials were refused. That
 * mark counts while its cooldown runs, and after it only if the stored access
 * token has also expired - no refresh has succeeded since, or it would have
 * moved `expiresAt`. Either way the cached figures describe the account as it
 * was, and it cannot serve requests now.
 */
function readPluginQuotaFailure(entry, account, now) {
	if (Number.isFinite(entry.readFailedAt)) {
		return {
			since: Number.isFinite(entry.readFailedSince) ? entry.readFailedSince : entry.readFailedAt,
			message: typeof entry.readError === "string" && entry.readError ? entry.readError : "the plugin could not read it",
		};
	}
	const coolingDown = Number.isFinite(account.coolingDownUntil) && account.coolingDownUntil > now;
	const tokenExpired = Number.isFinite(account.expiresAt) && account.expiresAt <= now;
	if (account.cooldownReason === "auth-failure" && (coolingDown || tokenExpired)) {
		return { since: undefined, message: "the plugin's last request with it was refused (auth failure)" };
	}
	return undefined;
}

/**
 * A window nobody has drawn from reports "now plus the window" as its reset.
 * The plugin now drops that reset, but a snapshot an older build wrote still
 * carries it, so it is recognized by lying a whole window after the reading.
 */
function isCachedWindowNotStarted(limit, readAt) {
	if (limit.usedPercent !== 0) return false;
	if (limit.resetAtMs === undefined) return true;
	const windowMs = (limit.windowMinutes ?? 0) * 60_000;
	return windowMs > 0 && limit.resetAtMs - readAt >= windowMs - 60_000;
}

function toCachedLimitsReading(reading, usageMod, quotaDisplay) {
	const windows = reading.account.limits.map((limit) => {
		const usedPercent =
			typeof limit.usedPercent === "number"
				? limit.usedPercent
				: typeof limit.leftPercent === "number"
					? 100 - limit.leftPercent
					: undefined;
		const window = { usedPercent, windowMinutes: limit.windowMinutes };
		if (isCachedWindowNotStarted({ ...limit, usedPercent }, reading.readAt)) {
			return { ...window, notStarted: true };
		}
		return { ...window, resetAtMs: limit.resetAtMs };
	});
	const count = reading.account.resetCredits;
	const applicable = reading.account.resetCreditsApplicable;
	return {
		source: "cache",
		readAt: reading.readAt,
		planType: reading.account.planType ?? null,
		windows,
		limits: windows.map((window) =>
			usageMod.toUsageLimitPayload(
				usageMod.formatUsageLimitTitle(window.windowMinutes),
				window,
				quotaDisplay,
			),
		),
		// The snapshot keeps the credit balance only for an account that has
		// one, and the redeemable reset count without the banked total, so
		// only what it does keep is reported - in the same raw form the live
		// read emits, since `--json` callers parse the field as a number.
		credits: reading.account.credits && usageMod.spendableUsageCreditsValue
			? usageMod.spendableUsageCreditsValue(reading.account.credits)
			: null,
		resetCredits: null,
		resetCreditsSummary:
			typeof count === "number" && count > 0
				? `${count} ${typeof applicable === "number" ? "applicable now" : "banked"}`
				: null,
	};
}

/**
 * Write a live read of the whole pool as the plugin's snapshot, in the shape
 * its poller writes. The file is shared by every OpenCode window on the
 * machine, so it is written only when the result is at least as complete and
 * as current as what it replaces:
 *
 * - an account this run failed to read keeps its previous entry, and the
 *   snapshot then keeps the older time, exactly as the poller does; an account
 *   with no previous entry to keep means no write, because a snapshot missing
 *   an account would judge the pool on a subset;
 * - a previous snapshot that describes a different pool is left alone, judged
 *   by fingerprint or by pool position and email, since a rotated token
 *   changes a fingerprint without changing the pool;
 * - a snapshot another process wrote while this run was reading is left
 *   alone, since it is as new as this one or newer.
 */
async function writePluginQuotaReadings({ quotaCacheMod, stateDir, now, live, previous, pool, usageMod }) {
	if (!quotaCacheMod?.writeTuiQuotaOverviewSnapshot) return;
	const samePoolAs = (entry) =>
		pool.some(({ index, account }) =>
			entry.fingerprint === usageMod.createUsageAccountFingerprint(account) ||
			(entry.index === index + 1 &&
				typeof account.email === "string" &&
				entry.email?.trim().toLowerCase() === account.email.trim().toLowerCase()),
		);
	if (previous && !previous.raw.accounts.every(samePoolAs)) return;
	const accounts = [...live];
	let carriedOver = false;
	for (const { index, account } of pool) {
		if (accounts.some((entry) => entry.index === index + 1)) continue;
		const kept = previous && findPluginQuotaEntry(previous.raw, account, usageMod);
		if (!kept) return;
		accounts.push({ ...kept, fetchedAt: kept.fetchedAt ?? previous.raw.fetchedAt });
		carriedOver = true;
	}
	accounts.sort((left, right) => left.index - right.index);
	const path = quotaCacheMod.getTuiQuotaOverviewCachePath(stateDir);
	const current = await quotaCacheMod.readTuiQuotaOverviewSnapshot(path);
	if (JSON.stringify(current) !== JSON.stringify(previous?.raw)) return;
	await quotaCacheMod.writeTuiQuotaOverviewSnapshot(
		{
			version: quotaCacheMod.TUI_QUOTA_CACHE_VERSION,
			fetchedAt: carriedOver && previous ? Math.min(previous.raw.fetchedAt, now) : now,
			accounts,
		},
		path,
	);
}

const WORKSPACE_NAME_CACHE_FILE = "oc-codex-multi-auth-workspace-names.json";
const WORKSPACE_NAME_CACHE_VERSION = 1;
// The name is decoration, so a slow lookup gives up long before a usage fetch
// would.
const WORKSPACE_NAME_LOOKUP_TIMEOUT_MS = 5_000;

async function readWorkspaceNameCache(stateDir) {
	const names = new Map();
	try {
		const cachePath = join(stateDir, WORKSPACE_NAME_CACHE_FILE);
		// A FIFO here would block the read forever; treat it as an empty cache.
		if (specialFileError(cachePath)) return names;
		const parsed = JSON.parse(await readFile(cachePath, "utf-8"));
		if (parsed?.version !== WORKSPACE_NAME_CACHE_VERSION || typeof parsed.accounts !== "object") {
			return names;
		}
		for (const [id, record] of Object.entries(parsed.accounts ?? {})) {
			const name = record?.name;
			if (name === null) names.set(id, null);
			else if (typeof name === "string") {
				names.set(id, name.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim() || null);
			}
		}
	} catch {
		// A missing or unreadable cache is an empty one.
	}
	return names;
}

async function writeWorkspaceNameCache(stateDir, names, now) {
	const accounts = Object.fromEntries(
		[...names].map(([id, name]) => [id, { name, checkedAt: now }]),
	);
	await writeFileAtomic(
		join(stateDir, WORKSPACE_NAME_CACHE_FILE),
		`${JSON.stringify({ version: WORKSPACE_NAME_CACHE_VERSION, accounts }, null, 2)}\n`,
	);
}

/**
 * Name the Business workspace each account belongs to.
 *
 * Names are remembered on disk, because a workspace is renamed far more
 * rarely than `limits` is run: an account is asked about only the first time
 * it is seen, or under `--refresh`. One answer lists every workspace the login
 * is a member of, so an id another account already named is not asked about
 * again, and a personal account is remembered as having no name. The lookup
 * is decoration: a failure only drops the line.
 */
async function attachWorkspaceNames({ results, entryAccounts, entryWorkspaceIds, stateDir, refresh, lookup, warn }) {
	const known = refresh ? new Map() : await readWorkspaceNameCache(stateDir);
	let changed = false;
	for (const entry of results) {
		const workspaceId = entryWorkspaceIds.get(entry);
		if (!workspaceId || known.has(workspaceId) || entry.error || entry.readFailure) continue;
		try {
			const names = await lookup(entryAccounts.get(entry), entry.source === "live");
			if (!names) continue;
			for (const [id, name] of names) known.set(id, name);
			if (!known.has(workspaceId)) known.set(workspaceId, null);
			changed = true;
		} catch (error) {
			warn(`Failed to read workspace names: ${formatErrorForLog(error)}`);
		}
	}
	for (const entry of results) {
		const workspaceId = entryWorkspaceIds.get(entry);
		entry.workspaceName = (workspaceId && known.get(workspaceId)) ?? null;
	}
	if (!changed) return;
	try {
		await writeWorkspaceNameCache(stateDir, known, Date.now());
	} catch (error) {
		warn(`Failed to cache workspace names: ${formatErrorForLog(error)}`);
	}
}

/**
 * What `--sort usage` and `--sort reset` compare: the account's governing
 * window, the one with the least headroom, since that is the one that stops a
 * request. Ties go to the later reset, so an account with both windows spent
 * is ranked by when it actually becomes usable again. Only the two windows
 * that govern ordinary requests count, matching the pool total, and a window
 * that has not started has no renewal to rank by.
 */
function readLimitsSortKeys(usageMod, windows) {
	let governing;
	for (const window of windows) {
		if (!usageMod.hasUsageWindow(window) || !Number.isFinite(window.usedPercent)) continue;
		if (
			!governing ||
			window.usedPercent > governing.usedPercent ||
			(window.usedPercent === governing.usedPercent &&
				(window.resetAtMs ?? -Infinity) > (governing.resetAtMs ?? -Infinity))
		) {
			governing = window;
		}
	}
	return {
		usedPercent: governing?.usedPercent,
		resetAtMs: governing && !governing.notStarted && Number.isFinite(governing.resetAtMs)
			? governing.resetAtMs
			: undefined,
	};
}

/**
 * Accounts whose key is unknown (a failed fetch, a window not yet started)
 * sort last in either direction, and ties fall back to the account number so
 * the order is stable between runs.
 */
function sortLimitsEntries(entries, sortKeys, sort) {
	const keyOf = (entry) => {
		if (sort.by === "account") return entry.index;
		const keys = sortKeys.get(entry);
		return sort.by === "usage" ? keys?.usedPercent : keys?.resetAtMs;
	};
	const direction = sort.direction === "desc" ? -1 : 1;
	return [...entries].sort((left, right) => {
		const leftKey = keyOf(left);
		const rightKey = keyOf(right);
		if (leftKey === undefined && rightKey !== undefined) return 1;
		if (rightKey === undefined && leftKey !== undefined) return -1;
		if (leftKey !== undefined && leftKey !== rightKey) {
			return direction * (leftKey - rightKey);
		}
		return left.index - right.index;
	});
}

const LIMITS_USAGE_COLORS = [
	[99, "\u001b[31m"],
	[80, "\u001b[38;5;208m"],
	[60, "\u001b[33m"],
	[0, "\u001b[32m"],
];

/**
 * Colour keyed on consumption whatever `quotaDisplay` words it as. It follows
 * the rounded figure printed beside it, so `99% used` is never shown orange.
 */
function colorLimitsPercent(text, usedPercent, render) {
	if (!render?.color) return text;
	const code = LIMITS_USAGE_COLORS.find(([floor]) => usedPercent >= floor)?.[1];
	return code ? `${code}${text}\u001b[0m` : text;
}

function formatLimitsPercent(limit, render) {
	if (typeof limit.leftPercent !== "number") return "unavailable";
	const mode = render?.quotaDisplay ?? "free";
	const usedPercent = 100 - limit.leftPercent;
	const text = mode === "used" ? `${usedPercent}% used` : `${limit.leftPercent}% left`;
	return colorLimitsPercent(text, usedPercent, render);
}

function formatLimitsRenewal(limit, render, now) {
	if (limit.notStarted) return "not started (the window opens on first use)";
	const usageMod = render?.usageMod;
	if (!Number.isFinite(limit.resetAtMs) || !usageMod?.formatUsageResetTimestamp) return undefined;
	const at = usageMod.formatUsageResetTimestamp(limit.resetAtMs);
	if (!at) return undefined;
	if (limit.resetAtMs <= now) return `${at} (passed since this reading)`;
	const countdown = usageMod.formatUsageCountdown(limit.resetAtMs - now);
	return countdown ? `${at} (in ${countdown})` : at;
}

/** `2026-09-27 13:17:22 (14m ago)`. */
function formatLimitsReadTime(readAt, render, now) {
	const usageMod = render?.usageMod;
	if (!Number.isFinite(readAt) || !usageMod?.formatUsageResetTimestamp) return undefined;
	const at = usageMod.formatUsageResetTimestamp(Math.floor(readAt / 1000) * 1000);
	const age = now - readAt >= 60_000 ? `${usageMod.formatUsageCountdown(now - readAt)} ago` : "just now";
	return `${at} (${age})`;
}

function describeLimitsReadings(readings, render, now) {
	const at = readings && formatLimitsReadTime(readings.readAt, render, now);
	if (!at) return undefined;
	if (readings.source === "live") return `read live at ${at}`;
	return `the plugin's last readings, taken ${at}; --refresh reads every account live`;
}

function buildLimitsAccountRows(account, render, now, readings) {
	const rows = [];
	if (account.workspaceName) rows.push(["Business account", account.workspaceName]);
	if (account.error) {
		rows.push(["Error", account.error]);
		return rows;
	}
	if (account.readFailure) {
		const since = Number.isFinite(account.readFailure.since)
			? ` (failing since ${formatLimitsReadTime(account.readFailure.since, render, now)})`
			: "";
		rows.push(["Error", `${account.readFailure.message}${since}; last known figures below, left out of the pool total`]);
	}
	for (const limit of account.limits ?? []) {
		rows.push([limit.name, formatLimitsPercent(limit, render)]);
		const renewal = formatLimitsRenewal(limit, render, now);
		if (renewal) rows.push(["Renews", renewal]);
	}
	if ((account.limits ?? []).length === 0) rows.push([null, "No usage windows reported yet."]);
	const planName = account.planName ?? account.planType;
	if (planName) {
		const allotment = account.planMultiplier ? ` (${account.planMultiplier})` : "";
		rows.push(["Plan", `${planName}${allotment}`]);
	}
	if (account.credits) rows.push(["Credits", account.credits]);
	const hasResets = account.resetCredits
		? account.resetCredits.available > 0
		: Boolean(account.resetCreditsSummary);
	if (hasResets) rows.push(["Resets", account.resetCreditsSummary]);
	// Only a reading taken at a different moment from the one the header
	// names gets its own time.
	if (readings && Number.isFinite(account.readAt) && account.readAt !== readings.readAt) {
		const at = formatLimitsReadTime(account.readAt, render, now);
		if (at) rows.push(["Read", account.source === "live" ? `${at}, live` : at]);
	}
	return rows;
}

function limitsKeyWidth(rows) {
	return Math.max(0, ...rows.filter(([key]) => key !== null).map(([key]) => key.length));
}

function printLimitsRows(rows, indent, width = limitsKeyWidth(rows)) {
	for (const [key, value] of rows) {
		console.log(key === null ? `${indent}${value}` : `${indent}${`${key}:`.padEnd(width + 1)} ${value}`);
	}
}

function printLimitsResult(payload, json, render) {
	if (json) {
		console.log(JSON.stringify(payload, null, 2));
		return;
	}
	console.log(`oc-codex-multi-auth limits`);
	if (payload.message) console.log(payload.message);
	if (payload.error) {
		// Failure text belongs on stderr; the JSON contract above already
		// covers machine consumers.
		console.error(`Storage: ${payload.storagePath}`);
		console.error(`Error: ${payload.error}`);
		return;
	}
	const now = Date.now();
	const readings = describeLimitsReadings(payload.readings, render, now);
	const header = [
		["Storage", payload.storagePath],
		["Accounts", String(payload.totalAccounts)],
		...(payload.sort ? [["Sort", `${payload.sort.by} (${payload.sort.direction})`]] : []),
		...(readings ? [["Readings", readings]] : []),
	];
	const footer = [
		...(payload.poolSummary ? [["Pool", payload.poolSummary]] : []),
		...(payload.nextAction ? [["Next", payload.nextAction]] : []),
	];
	// The header and the pool total share one column, and every account's rows
	// share another, so the report reads down straight edges rather than each
	// block lining up only with itself.
	const topWidth = limitsKeyWidth([...header, ...footer]);
	printLimitsRows(header, "", topWidth);
	const accountRows = (payload.accounts ?? []).map((account) => ({
		account,
		rows: buildLimitsAccountRows(account, render, now, payload.readings),
	}));
	const rowWidth = limitsKeyWidth(accountRows.flatMap(({ rows }) => rows));
	for (const { account, rows } of accountRows) {
		console.log("");
		const label = account.email ? `${account.label} (${account.email})` : account.label;
		console.log(`- [${account.index}] ${label}`);
		printLimitsRows(rows, "  ", rowWidth);
	}
	if (footer.length > 0) {
		console.log("");
		printLimitsRows(footer, "", topWidth);
	}
}

export async function runStandaloneCommand(command, argv = [], options = {}) {
	if (command === "cleanup") {
		const { runCleanup } = await import("./cleanup.js");
		return runCleanup(argv, options);
	}
	if (command === "rotation") {
		const { runRotationValidate } = await import("./rotation-validate.js");
		return runRotationValidate(argv);
	}
	let parsed;
	try {
		parsed = parseStandaloneArgs(argv);
	} catch (error) {
		// With --json on the line the caller expects parseable stdout, so
		// usage text must not contaminate it — it goes to stderr either way.
		printHelp(argv.includes("--json") ? console.error : undefined);
		throw error;
	}
	const invokedCommand = command;
	if (command === "diag") {
		// diag is the deep-doctor alias; the payload still names the command
		// the user actually invoked so `diag --json` reports "diag".
		command = "doctor";
		parsed.deep = true;
	}
	if (parsed.help) {
		printHelp();
		return { exitCode: 0, action: "help" };
	}
	if (command === "warm") {
		return runWarmCommand(parsed, options);
	}
	if (command === "limits") {
		return runLimitsCommand(parsed, options);
	}
	const { env = process.env } = options;
	const resolution = resolveStandaloneStorage(parsed, env, options.projectDir);
	const storagePath = resolution.storagePath;
	const repairRequested = command === "doctor" && parsed.fix;
	// A `.migrated-to-keychain.<ts>` selection is a rollback artifact. Mutating
	// commands (doctor --fix; warm and limits carry their own checks) must
	// never write to it, so they are refused outright. Read-only commands may
	// still inspect the frozen copy the operator explicitly named - the file
	// is a valid V3 pool snapshot - with a warning that the live pool moved.
	const selectedFileError = repairRequested ? keychainSelectedFileError(parsed) : null;
	const selectedFileWarning =
		!repairRequested && parsed.configPath && isKeychainMigratedBackupPath(parsed.configPath)
			? `${resolve(parsed.configPath)} is a keychain-migration backup ` +
				`(${KEYCHAIN_MIGRATION_MARKER} suffix): a frozen copy, not the live pool. ` +
				"Restore it through the codex-keychain rollback flow."
			: null;
	let storage = null;
	let error = null;
	if (!selectedFileError && (parsed.configPath || !repairRequested)) {
		({ storage, error } = await readStandaloneStorage(storagePath));
	}
	error ??= selectedFileError;
	const appliedFixes = [];
	const fixErrors = [];
	if (repairRequested && !error) {
		const previousKeychain = process.env.CODEX_KEYCHAIN;
		try {
			const [storageMod, repairMod = storageMod, shutdownMod = storageMod] = options.loadDoctorRuntime
				? await options.loadDoctorRuntime()
				: [await loadCoreRuntime("doctor")];
			// A CLI file selection must not read or replace the global keychain pool.
			if (parsed.configPath) process.env.CODEX_KEYCHAIN = "0";
			pointStorageModuleAtResolution(storageMod, resolution);
			shutdownMod.setShutdownOwnsProcess(true);
			try {
				storage = await storageMod.loadAccounts();
			} catch (loadError) {
				// Typed storage errors (UNSUPPORTED_SCHEMA_VERSION, unknown V2)
				// carry exact in-tree copy plus an upgrade/recovery hint, and the
				// load never got far enough to attempt a repair. Surface them on
				// the error channel (exit 1) instead of the generic catch below,
				// which is reserved for unknown throws so upstream failure text
				// never reaches output unredacted.
				if (loadError && typeof loadError.code === "string") {
					const rendered = formatErrorForLog(loadError);
					// StorageError.message already embeds its hint — do not print it twice.
					const hint = typeof loadError.hint === "string" && !rendered.includes(loadError.hint) ? ` ${loadError.hint}` : "";
					error = `${rendered}${hint}`;
				} else {
					throw loadError;
				}
			}
			if (!storage && !error) {
				// `loadAccounts` swallows JSON parse/IO errors and returns null. In
				// default-path mode the pre-read above was skipped (keychain routing
				// may own the pool), so probe the JSON file here: a corrupt file must
				// surface as a parse error (exit 1) instead of "No accounts
				// configured" (exit 0). ENOENT stays silent - a missing file with an
				// empty keychain legitimately means no accounts yet. Skipped when a
				// typed load error already set `error`; the probe would only
				// overwrite the precise schema message with its own paraphrase.
				const probe = await readStandaloneStorage(storagePath);
				if (probe.error) error = probe.error;
			}
			if (!error) {
				const repair = await repairMod.repairDoctorAccounts(storage?.accounts ?? []);
				appliedFixes.push(...repair.appliedFixes);
				fixErrors.push(...repair.fixErrors);
				storage = (await storageMod.loadAccounts()) ?? storage;
			}
		} catch {
			fixErrors.push("Doctor repair could not complete. Check the selected storage file and installed runtime.");
		} finally {
			if (parsed.configPath) {
				if (previousKeychain === undefined) delete process.env.CODEX_KEYCHAIN;
				else process.env.CODEX_KEYCHAIN = previousKeychain;
			}
		}
	}
	const accounts = summarizeStandaloneAccounts(storage, parsed.includeSensitive, parsed.tag);
	const totalAccounts = Array.isArray(storage?.accounts) ? storage.accounts.length : 0;
	// `doctor` also inspects the quarantined pool beside the active accounts
	// file (same sibling placement as `getFlaggedAccountsPath` in the plugin):
	// an unreadable flagged file is reported rather than silently skipped.
	const flaggedProbe = command === "doctor"
		? await readStandaloneFlaggedPool(storagePath, parsed, resolution, env, options)
		: null;
	const flaggedAccounts = flaggedProbe?.storage
		? summarizeStandaloneAccounts(flaggedProbe.storage, parsed.includeSensitive, parsed.tag)
		: [];
	const payload = {
		command: invokedCommand,
		storagePath,
		storageScope: resolution.scope,
		totalAccounts,
		shownAccounts: accounts.length,
		activeIndex: typeof storage?.activeIndex === "number" ? storage.activeIndex : 0,
		activeIndexByFamily: storage?.activeIndexByFamily ?? {},
		accounts,
		error,
		warning: selectedFileWarning ?? undefined,
	};
	if (command === "dashboard") {
		payload.message = "Standalone dashboard server is not launched by this safe CLI; use status/list/limits/health or OpenCode codex-dashboard.";
		payload.nextAction = "Run oc-codex-multi-auth status or open OpenCode and call codex-dashboard.";
	} else if (command === "doctor") {
		payload.flagged = {
			storagePath: resolveStandaloneStorageFile(storagePath, "flagged"),
			totalAccounts: flaggedAccounts.length,
			accounts: flaggedAccounts,
			error: flaggedProbe?.error ?? null,
		};
		payload.message = error ? "Storage could not be parsed." : totalAccounts > 0 ? "Local diagnostics completed." : "No accounts configured.";
		payload.deep = parsed.deep;
		payload.fixApplied = parsed.fix ? appliedFixes.length > 0 : undefined;
		if (parsed.fix) {
			payload.appliedFixes = appliedFixes;
			payload.fixErrors = fixErrors;
		}
		payload.nextAction = totalAccounts > 0 ? "Run oc-codex-multi-auth health --json for scriptable checks." : "Run opencode auth login.";
	} else if (command === "health") {
		payload.healthyCount = accounts.filter((account) => account.enabled && account.hasRefreshToken).length;
		payload.unhealthyCount = accounts.filter((account) => !account.enabled || !account.hasRefreshToken).length;
	} else if (command === "status") {
		payload.message = totalAccounts > 0 ? "Account storage loaded." : "No accounts configured.";
	}
	printStandaloneResult(invokedCommand, payload, parsed.json);
	const flaggedError = payload.flagged?.error;
	return {
		exitCode: error || fixErrors.length > 0 || flaggedError ? 1 : 0,
		action: invokedCommand,
		storagePath,
		storageScope: resolution.scope,
	};
}

// Top-level keys inside `provider.openai` that the installer owns absolutely.
// These are always sourced from the template (overwritten or removed) so the
// plugin's required runtime shape is authoritative. Any OTHER key the user has
// placed under `provider.openai` is preserved as-is. `models` is handled
// separately because it's a map where user-added model ids must survive while
// template-shipped ids win on collision.
const MANAGED_OPENAI_KEYS = new Set(["baseURL", "apiKey", "options"]);

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Keys a config file may spell but a merge loop must never copy: assigning
// `result["__proto__"] = value` hits the Object.prototype setter and rewrites
// the merged object's prototype instead of adding an own property, and
// `constructor`/`prototype` collide with inherited members the same way. A
// key that names engine internals is not a usable provider/model id anyway.
const UNSAFE_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isUnsafeMergeKey(key) {
	return UNSAFE_MERGE_KEYS.has(key);
}

// Deep-merge `provider.openai` preserving unknown user keys while letting the
// installer overwrite the managed shape it ships. This replaces the earlier
// wholesale overwrite which clobbered custom user-added keys (see audit top-20
// #6). Managed keys the template replaces - and stale managed model ids the
// catalog prunes - are reported through `options.onNotice` so the override is
// never silent (key names only; values may carry secrets).
function mergeOpenaiProvider(existingOpenai, templateOpenai, options = {}) {
	const existingSafe = isPlainObject(existingOpenai) ? existingOpenai : {};
	const templateSafe = isPlainObject(templateOpenai) ? templateOpenai : {};
	const modelKeysToRemove = options.modelKeysToRemove instanceof Set
		? options.modelKeysToRemove
		: new Set();
	const onNotice = typeof options.onNotice === "function" ? options.onNotice : null;

	if (existingOpenai !== undefined && !isPlainObject(existingOpenai)) {
		onNotice?.(
			"Warning: existing provider.openai is not a JSON object; it will be replaced by the template catalog.",
		);
	}

	const result = {};

	// 1. Start with the user's non-managed keys (unknown-to-installer settings).
	for (const [key, value] of Object.entries(existingSafe)) {
		if (MANAGED_OPENAI_KEYS.has(key)) continue;
		if (key === "models") continue; // handled explicitly below
		if (isUnsafeMergeKey(key)) continue;
		result[key] = value;
	}

	// 2. Apply template-managed keys. Installer is source of truth for these.
	for (const [key, value] of Object.entries(templateSafe)) {
		if (key === "models") continue; // handled explicitly below
		if (isUnsafeMergeKey(key)) continue;
		result[key] = value;
	}

	// 3. Merge `models` by id: template wins on collision, user-added ids survive.
	// A non-object `models` (array, string, number) cannot be merged - it is
	// replaced wholesale, and that loss must be announced rather than silent.
	if (existingSafe.models !== undefined && !isPlainObject(existingSafe.models)) {
		onNotice?.(
			"Warning: existing provider.openai.models is not a JSON object; it will be replaced by the template catalog.",
		);
	}
	const existingModels = isPlainObject(existingSafe.models) ? existingSafe.models : {};
	const templateModels = isPlainObject(templateSafe.models) ? templateSafe.models : {};
	const prunedExistingModels = Object.fromEntries(
		Object.entries(existingModels).filter(
			([key]) => !modelKeysToRemove.has(key) && !isUnsafeMergeKey(key),
		),
	);
	const safeTemplateModels = Object.fromEntries(
		Object.entries(templateModels).filter(([key]) => !isUnsafeMergeKey(key)),
	);
	const mergedModels = { ...prunedExistingModels, ...safeTemplateModels };
	if (Object.keys(mergedModels).length > 0) {
		result.models = mergedModels;
	}

	if (onNotice) {
		const replacedManagedKeys = Object.keys(existingSafe).filter((key) => MANAGED_OPENAI_KEYS.has(key));
		if (replacedManagedKeys.length > 0) {
			onNotice(
				`Warning: provider.openai field(s) ${replacedManagedKeys.join(", ")} are managed by the installer; ` +
					"the existing values will be replaced by the template catalog.",
			);
		}
		const removedModelKeys = Object.keys(existingModels).filter((key) => modelKeysToRemove.has(key));
		if (removedModelKeys.length > 0) {
			onNotice(
				`Warning: removing stale managed model entr${removedModelKeys.length === 1 ? "y" : "ies"}: ` +
					`${removedModelKeys.join(", ")}.`,
			);
		}
	}

	return result;
}

// Naive line-by-line diff for displaying config changes in dry-run. Good enough
// for eyeballing; not intended to be parsed or round-tripped.
function formatConfigDiff(existingConfig, nextConfig) {
	const oldText = existingConfig === undefined ? "" : formatJson(existingConfig);
	const newText = formatJson(nextConfig);
	if (oldText === newText) {
		return "(no changes)";
	}
	const lines = [];
	lines.push("--- existing");
	lines.push("+++ proposed");
	if (existingConfig === undefined) {
		lines.push("- (no existing config)");
	} else {
		for (const line of oldText.split("\n")) {
			lines.push(`- ${line}`);
		}
	}
	for (const line of newText.split("\n")) {
		lines.push(`+ ${line}`);
	}
	return lines.join("\n");
}

function formatRedactedConfigDiff(existingConfig, nextConfig) {
	const missing = Symbol("missing");
	const changes = [];
	const visit = (existing, next, path) => {
		if (existing === missing) {
			changes.push(`+ ${path}`);
			return;
		}
		if (next === missing) {
			changes.push(`- ${path}`);
			return;
		}
		if (Object.is(existing, next)) return;

		if (Array.isArray(existing) && Array.isArray(next)) {
			const length = Math.max(existing.length, next.length);
			for (let index = 0; index < length; index += 1) {
				visit(
					index < existing.length ? existing[index] : missing,
					index < next.length ? next[index] : missing,
					`${path}[${index}]`,
				);
			}
			return;
		}

		if (isPlainObject(existing) && isPlainObject(next)) {
			const keys = new Set([...Object.keys(existing), ...Object.keys(next)]);
			for (const key of keys) {
				visit(
					Object.hasOwn(existing, key) ? existing[key] : missing,
					Object.hasOwn(next, key) ? next[key] : missing,
					`${path}.${key}`,
				);
			}
			return;
		}

		changes.push(`~ ${path}`);
	};

	visit(existingConfig === undefined ? missing : existingConfig, nextConfig, "$");
	return changes.length > 0 ? changes.join("\n") : "(no changes)";
}

function mergeFullTemplate(modernTemplate, legacyTemplate) {
	const modernModels = modernTemplate.provider?.openai?.models ?? {};
	const legacyModels = legacyTemplate.provider?.openai?.models ?? {};
	const overlappingKeys = Object.keys(modernModels).filter((key) => Object.hasOwn(legacyModels, key));

	if (overlappingKeys.length > 0) {
		throw new Error(`Full config template collision for model keys: ${overlappingKeys.join(", ")}`);
	}

	return {
		...modernTemplate,
		provider: {
			...(modernTemplate.provider ?? {}),
			openai: {
				...(modernTemplate.provider?.openai ?? {}),
				models: {
					...modernModels,
					...legacyModels,
				},
			},
		},
	};
}

function getTemplateModelKeys(template) {
	return new Set(Object.keys(template.provider?.openai?.models ?? {}));
}

/**
 * Strip `//` and `/* ... *\/` comments while preserving positions: every
 * removed character becomes a space (newlines kept) so JSON.parse error
 * positions still point at the user's text. A char-by-char state machine, not
 * a regex - only text outside string literals is touched, and escapes inside
 * strings are honored so a `\"` never ends a string early.
 */
function stripJsonComments(source) {
	const length = source.length;
	let result = "";
	let index = 0;
	let inString = false;
	let inLineComment = false;
	let inBlockComment = false;

	while (index < length) {
		const char = source[index];
		const next = source[index + 1];

		if (inLineComment) {
			if (char === "\n" || char === "\r") {
				inLineComment = false;
				result += char;
			} else {
				result += " ";
			}
			index += 1;
			continue;
		}

		if (inBlockComment) {
			if (char === "*" && next === "/") {
				inBlockComment = false;
				result += "  ";
				index += 2;
				continue;
			}
			result += char === "\n" || char === "\r" ? char : " ";
			index += 1;
			continue;
		}

		if (inString) {
			result += char;
			if (char === "\\" && index + 1 < length) {
				result += next;
				index += 2;
				continue;
			}
			if (char === '"') inString = false;
			index += 1;
			continue;
		}

		if (char === '"') {
			inString = true;
			result += char;
			index += 1;
			continue;
		}
		if (char === "/" && next === "/") {
			inLineComment = true;
			result += "  ";
			index += 2;
			continue;
		}
		if (char === "/" && next === "*") {
			inBlockComment = true;
			result += "  ";
			index += 2;
			continue;
		}

		result += char;
		index += 1;
	}

	// A comment or string left open at EOF means the file is truncated, not
	// merely commented: `{"a":1} /* never ends` would otherwise parse as a
	// healthy config and the merge would then overwrite the real tail bytes.
	if (inBlockComment) {
		throw new SyntaxError("Unterminated block comment in JSONC input.");
	}
	if (inString) {
		throw new SyntaxError("Unterminated string literal in JSONC input.");
	}

	return result;
}

/**
 * Remove trailing commas (`[1,]` / `{"a":1,}`) outside string literals,
 * replacing each dropped comma with a space so positions are preserved.
 * Run after stripJsonComments: a comma is only "trailing" when the next
 * non-whitespace character is `}` or `]`, and comments have already been
 * blanked so a `// x\n, }` sequence reads correctly.
 */
function stripJsonTrailingCommas(source) {
	const length = source.length;
	let result = "";
	let index = 0;
	let inString = false;

	while (index < length) {
		const char = source[index];

		if (inString) {
			result += char;
			if (char === "\\" && index + 1 < length) {
				result += source[index + 1];
				index += 2;
				continue;
			}
			if (char === '"') inString = false;
			index += 1;
			continue;
		}

		if (char === '"') {
			inString = true;
			result += char;
			index += 1;
			continue;
		}

		if (char === ",") {
			let lookahead = index + 1;
			while (lookahead < length && /\s/.test(source[lookahead])) lookahead += 1;
			if (lookahead < length && (source[lookahead] === "}" || source[lookahead] === "]")) {
				result += " ";
				index += 1;
				continue;
			}
		}

		result += char;
		index += 1;
	}

	return result;
}

/**
 * Conservative JSONC parse: line/block comments and trailing commas are
 * stripped only where string literals cannot see them. OpenCode's own config
 * files are JSONC in the wild, so a config carrying comments must merge like
 * a plain-JSON one instead of falling into the unparseable path.
 */
function parseJsonc(content) {
	return JSON.parse(stripJsonTrailingCommas(stripJsonComments(content)));
}

async function readJsonDocument(filePath) {
	// A named pipe/socket/device would block forever in readFile; refuse it
	// before touching the fd. Dangling/absent paths stay on the caller's
	// normal ENOENT handling.
	const special = specialFileError(filePath);
	if (special) throw special;
	try {
		const content = await readFile(filePath, "utf-8");
		return { content, value: parseJsonc(content.charCodeAt(0) === 0xfeff ? content.slice(1) : content) };
	} catch (error) {
		// Config files can hold apiKey material; a parse message that embeds a
		// raw excerpt of the file must not reach the terminal. IO errors
		// (ENOENT/EACCES) carry no file bytes and pass through as-is.
		if (error instanceof SyntaxError) {
			throw new SyntaxError(sanitizeJsonReadError(error));
		}
		throw error;
	}
}

async function readJson(filePath) {
	return (await readJsonDocument(filePath)).value;
}

/**
 * Detect `//` or `/* ... *\/` comments in JSONC source while ignoring `/`
 * sequences inside string literals (URLs make a naive indexOf check
 * false-positive on virtually every config). Used to warn before a rewrite
 * that would silently drop the operator's notes.
 */
function jsoncContainsComments(text) {
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === "\"") inString = false;
			continue;
		}
		if (ch === "\"") {
			inString = true;
			continue;
		}
		if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
			return true;
		}
	}
	return false;
}

async function renameWithWindowsRetry(sourcePath, destinationPath) {
	let lastError = null;

	for (let attempt = 0; attempt < WINDOWS_RENAME_RETRY_ATTEMPTS; attempt += 1) {
		try {
			await rename(sourcePath, destinationPath);
			return;
		} catch (error) {
			if (isWindowsLockError(error)) {
				lastError = error;
				await delay(WINDOWS_RENAME_RETRY_BASE_DELAY_MS * 2 ** attempt);
				continue;
			}
			throw error;
		}
	}

	if (lastError) {
		throw lastError;
	}
}

async function removeWithWindowsRetry(path, options) {
	let lastError = null;

	for (let attempt = 0; attempt < WINDOWS_RENAME_RETRY_ATTEMPTS; attempt += 1) {
		try {
			await rm(path, options);
			return;
		} catch (error) {
			if (isWindowsLockError(error)) {
				lastError = error;
				await delay(WINDOWS_RENAME_RETRY_BASE_DELAY_MS * 2 ** attempt);
				continue;
			}
			throw error;
		}
	}

	if (lastError) {
		throw lastError;
	}
}

async function writeFileAtomic(filePath, content) {
	const uniqueSuffix = `${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
	const tempPath = `${filePath}.${uniqueSuffix}.tmp`;

	try {
		await mkdir(dirname(filePath), { recursive: true });
		await writeFile(tempPath, content, { encoding: "utf-8", mode: 0o600 });
		try {
			// rename() unlinks whatever sits at the destination and puts the temp
			// file there: a symlink is not followed, it is replaced by a regular
			// file. That silently changes the layout the user configured, so the
			// replacement is announced while the write itself still proceeds.
			const existing = lstatSync(filePath);
			if (existing.isSymbolicLink()) {
				log(`Warning: ${filePath} is a symbolic link; it will be replaced by a regular file.`);
			} else if (existing.isFile()) {
				// The temp file is always 0600; renaming it over the destination
				// must not silently tighten or loosen permissions the file was
				// carrying (e.g. an admin-pinned 0444 becoming 0600).
				const existingMode = existing.mode & 0o777;
				if (existingMode !== 0o600) {
					await chmod(tempPath, existingMode);
				}
			}
		} catch (statError) {
			if (statError?.code !== "ENOENT") throw statError;
		}
		await renameWithWindowsRetry(tempPath, filePath);
	} catch (error) {
		await rm(tempPath, { force: true }).catch(() => {});
		throw error;
	}
}

async function loadTemplate(mode, paths) {
	if (mode === "modern") {
		return readJson(paths.modernTemplatePath);
	}
	if (mode === "legacy") {
		return readJson(paths.legacyTemplatePath);
	}

	const [modernTemplate, legacyTemplate] = await Promise.all([
		readJson(paths.modernTemplatePath),
		readJson(paths.legacyTemplatePath),
	]);

	return mergeFullTemplate(modernTemplate, legacyTemplate);
}

async function copyFileWithWindowsRetry(sourcePath, destinationPath) {
	let lastError = null;

	for (let attempt = 0; attempt < WINDOWS_RENAME_RETRY_ATTEMPTS; attempt += 1) {
		try {
			await copyFile(sourcePath, destinationPath);
			return;
		} catch (error) {
			if (isWindowsLockError(error)) {
				lastError = error;
				await delay(WINDOWS_RENAME_RETRY_BASE_DELAY_MS * 2 ** attempt);
				continue;
			}
			throw error;
		}
	}

	if (lastError) {
		throw lastError;
	}
}

async function backupConfig(sourcePath, dryRun) {
	const timestamp = new Date()
		.toISOString()
		.replace(/[:.]/g, "-")
		.replace("T", "_")
		.replace("Z", "");
	const backupPath = `${sourcePath}.bak-${timestamp}`;
	if (!dryRun) {
		await copyFileWithWindowsRetry(sourcePath, backupPath);
	}
	return backupPath;
}

async function removePluginFromCachePackage(paths, dryRun, desktopSpecifier) {
	if (!existsSync(paths.cachePackageJson)) {
		return;
	}
	if (!isEvictableCachePath(paths.cachePackageJson, paths.cacheDir)) {
		log(`Warning: refusing to update ${paths.cachePackageJson}: it does not resolve inside the OpenCode cache.`);
		return;
	}

	let cacheData;
	try {
		cacheData = await readJson(paths.cachePackageJson);
	} catch (error) {
		log(`Warning: Could not parse ${paths.cachePackageJson} (${formatErrorForLog(error)}). Skipping.`);
		return;
	}

	const sections = [
		"dependencies",
		"devDependencies",
		"peerDependencies",
		"optionalDependencies",
	];

	let changed = false;
	const managed = getManagedPackageNames();
	if (desktopSpecifier) managed.push(DESKTOP_PACKAGE_NAME);
	for (const section of sections) {
		const deps = cacheData?.[section];
		if (deps && typeof deps === "object") {
			for (const name of managed) {
				if (name in deps) {
					delete deps[name];
					changed = true;
				}
			}
		}
	}

	if (!changed) {
		return;
	}

	if (dryRun) {
		log(`[dry-run] Would update ${paths.cachePackageJson} to remove ${managed.join(", ")}`);
		return;
	}

	await writeFileAtomic(paths.cachePackageJson, formatJson(cacheData));
}

/**
 * Mirror of `isEvictableCachePath` in lib/auto-update-checker.ts. A recursive
 * delete must never act on a path that only spells like cache: the cache root
 * itself must not resolve through a symlink (`~/.cache/opencode -> ~` would
 * otherwise call the whole home directory "inside the cache"), and the
 * resolved target must stay inside the resolved root.
 */
function isEvictableCachePath(cachePath, cacheRoot) {
	const absolutePath = resolve(cachePath);
	const absoluteRoot = resolve(cacheRoot);
	if (!isInsideDirectory(absolutePath, absoluteRoot, process.platform)) return false;
	try {
		const realRoot = realpathSync(absoluteRoot);
		const rootIsSymlinked = process.platform === "win32"
			? realRoot.toLowerCase() !== absoluteRoot.toLowerCase()
			: realRoot !== absoluteRoot;
		if (rootIsSymlinked) return false;
		return isInsideDirectory(realpathSync(absolutePath), realRoot, process.platform);
	} catch {
		return false;
	}
}

/**
 * OpenCode 2.x installs config-file plugins through its own npm cache:
 * `~/.cache/opencode/npm/<name>@<spec>/<timestamp>/`. The managed package's
 * entry directories are the ones spelled `<name>` or `<name>@<spec>`;
 * unrelated packages under npm/ are left alone, and each candidate still has
 * to pass the same resolve-inside-cache check as the other targets.
 */
async function collectManagedVersionedCacheTargets(root) {
	const managed = getManagedPackageNames();
	const targets = [];
	// Scoped specifiers occupy npm/@scope/<name>@<spec>, not one directory
	// directly under npm/. Only inspect scopes belonging to this package.
	for (const scope of new Set(managed.map((name) => name.startsWith("@") ? name.split("/")[0] : ""))) {
		const directory = join(root, scope);
		let names;
		try {
			names = await readdir(directory);
		} catch (error) {
			if (error?.code !== "ENOENT") {
				log(`Warning: could not inspect plugin cache ${directory}: ${formatErrorForLog(error)}`);
			}
			continue;
		}
		for (const name of names) {
			const specifier = scope ? `${scope}/${name}` : name;
			if (managed.some((pkg) => specifier === pkg || specifier.startsWith(`${pkg}@`))) {
				targets.push(join(directory, name));
			}
		}
	}
	return targets;
}

function desktopCacheTargets(paths, specifier) {
	if (!specifier) return [];
	// Do not evict other Desktop tags or version pins from the versioned cache.
	const specs = specifier === DESKTOP_PACKAGE_NAME ? [specifier, `${specifier}@latest`] : [specifier];
	return [join(paths.cacheDir, "node_modules", DESKTOP_PACKAGE_NAME),
		...specs.flatMap((spec) => [join(paths.cacheDir, "packages", spec), join(paths.cacheNpmDir, spec)])];
}

async function clearCacheTargets(paths, targets, dryRun) {
	for (const target of new Set(targets)) {
		if (dryRun) {
			log(`[dry-run] Would remove ${target}`);
			continue;
		}
		if (!existsSync(target)) continue;
		if (!isEvictableCachePath(target, paths.cacheDir)) {
			log(`Warning: refusing to remove ${target}: it does not resolve inside the OpenCode cache.`);
			continue;
		}
		await removeWithWindowsRetry(target, { recursive: target !== paths.cacheBunLock, force: true });
	}
}

async function clearCache(paths, dryRun, skipCacheClear, desktopSpecifier) {
	if (skipCacheClear) {
		log("Skipping cache clear (--no-cache-clear).");
		await removePluginFromCachePackage(paths, dryRun);
		return;
	}

	await clearCacheTargets(paths, [
		...paths.cacheNodeModulesPaths,
		...paths.cachePackagePaths,
		...await collectManagedVersionedCacheTargets(join(paths.cacheDir, "packages")),
		...await collectManagedVersionedCacheTargets(paths.cacheNpmDir),
		...desktopCacheTargets(paths, desktopSpecifier),
		paths.cacheBunLock,
	], dryRun);

	await removePluginFromCachePackage(paths, dryRun, desktopSpecifier);
}

async function selectDesktopChannel(list, paths, options, { desktop, dryRun }) {
	const entries = Array.isArray(list) ? list : [list];
	const managed = entries.map((entry) => {
		const spec = pluginEntrySpecifier(entry)?.trim();
		return DESKTOP_CHANNELS.includes(spec) && !pluginEntryPath(spec, paths.configDir);
	});
	const registered = managed.some(Boolean);
	const fresh = desktop && !registered && !entries.some((entry) => classifyPluginEntry(entry, {
		baseDirectory: paths.configDir, cacheDirectory: paths.cacheDir, packageNames: [DESKTOP_PACKAGE_NAME],
	}).name === DESKTOP_PACKAGE_NAME);
	if (!fresh && !registered) return { list };

	const { env = process.env, detectDesktopVersion: detect = detectDesktopVersion } = options;
	let version = env.OPENCODE_DESKTOP_VERSION;
	if (version === undefined) {
		try {
			version = await detect({ env, homeDir: paths.homeDir });
		} catch {
			// An inaccessible app is an unknown host, not permission to guess.
		}
	}
	const channel = desktopChannel(version);
	if (!channel) {
		const message = "Could not determine a supported OpenCode Desktop V2 version. Set OPENCODE_DESKTOP_VERSION to the installed version (e.g. 2.5.1 or 2.6.0).";
		if (fresh) throw new Error(message);
		log(`Warning: ${message} Keeping the existing Desktop registration.`);
		return { list, managed: true };
	}
	const specifier = channel === "electron" ? `${DESKTOP_PACKAGE_NAME}@electron` : DESKTOP_PACKAGE_NAME;
	log(`${dryRun ? "[dry-run] " : ""}OpenCode Desktop ${version}: ${channel} channel (${specifier}).`);
	const changes = new Map();
	const next = entries.map((entry, index) => {
		if (!managed[index] || pluginEntrySpecifier(entry) === specifier) return entry;
		changes.set(index, specifier);
		return withPluginSpecifier(entry, specifier);
	});
	return { list: changes.size ? next : list, managed: true, changes, specifier };
}

function formatDesktopDocument(document, desktop, next) {
	const { content, value } = document;
	const plugins = desktop.list ?? [];
	// A role migration can also remove/reorder existing registrations. Keep the
	// normal installer serializer for those broader, comment-free changes.
	if (!Array.isArray(plugins) || !plugins.every((entry, index) => entry === next.plugins[index]) ||
		Object.keys(value).some((key) => !Object.hasOwn(next, key))) {
		if (jsoncContainsComments(content)) throw new Error("Cannot safely migrate this commented plugins list; edit it directly or run update for Desktop only.");
		return formatJson(next);
	}
	return editVerifiedDesktopConfig(content, next, [{
		key: "plugins", changes: desktop.changes ?? [], additions: next.plugins.slice(plugins.length),
	}], value.$schema === next.$schema ? undefined : next.$schema);
}

function editVerifiedDesktopConfig(content, next, lists, schema) {
	const json = stripJsonTrailingCommas(stripJsonComments(content.replace(/^\uFEFF/, " ")));
	const result = editDesktopConfig(content, json, lists, schema);
	// Fail closed before backup or write if the focused edit doesn't represent
	// exactly the planned config. Never include raw config in the error.
	try {
		if (isDeepStrictEqual(parseJsonc(result.replace(/^\uFEFF/, "")), next)) return result;
	} catch {
		// JSON.parse may include secrets in its message.
	}
	throw new Error("Cannot safely edit the Desktop channel; check the global plugins list.");
}

async function updateDesktopChannel(paths, options, parsed) {
	const files = [paths.configPath, paths.jsoncConfigPath].filter(existsSync);
	if (!files.length) return undefined;
	if (files.length > 1) {
		log("Warning: Both opencode.json and opencode.jsonc exist. Resolve the duplicate global configs before updating the Desktop channel.");
		return undefined;
	}
	const [file] = files;
	let document;
	try {
		document = await readJsonDocument(file);
	} catch {
		log(`Warning: Cannot read ${file}; skipping Desktop channel selection.`);
		return undefined;
	}
	const existing = document.value;
	// OpenCode V2 normalizes legacy `plugin` entries alongside native `plugins`.
	const entries = ["plugin", "plugins"].flatMap((key) => Array.isArray(existing?.[key])
		? existing[key].map((entry, index) => ({ key, index, entry })) : []);
	const desktop = await selectDesktopChannel(entries.map(({ entry }) => entry), paths, options, parsed);
	if (desktop.changes?.size) {
		const next = { ...existing };
		const edits = new Map();
		for (const [position, target] of desktop.changes) {
			const { key, index } = entries[position];
			if (!edits.has(key)) {
				edits.set(key, new Map());
				next[key] = [...existing[key]];
			}
			edits.get(key).set(index, target);
			next[key][index] = desktop.list[position];
		}
		const lists = Array.from(edits, ([key, changes]) => ({ key, changes, additions: [] }));
		const text = editVerifiedDesktopConfig(document.content, next, lists);
		if (parsed.dryRun) log(`[dry-run] Would update the Desktop channel in ${file}`);
		else {
			await backupConfig(file, false);
			await writeFileAtomic(file, text);
			log(`Updated the Desktop channel in ${file}`);
		}
	}
	return desktop.specifier;
}

/** Route V2 installs without rewriting V1 entries or parallel JSONC config. */
export async function runInstaller(argv = process.argv.slice(2), options = {}) {
	const split = splitCommandArgv(argv);
	if (split.kind === "standalone") {
		return runStandaloneCommand(split.command, split.argv, options);
	}
	if (split.kind === "unknown") {
		// --json anywhere on the line means stdout must stay machine-clean.
		printHelp(argv.includes("--json") ? console.error : undefined);
		throw new Error(`Unknown command: ${split.command}`);
	}
	const { env = process.env } = options;
	const paths = buildPaths(resolveHomeDirectory(env));
	if (split.kind === "update") {
		let parsedUpdate;
		try {
			parsedUpdate = parseUpdateArgs(split.argv);
		} catch (error) {
			printHelp(split.argv.includes("--json") ? console.error : undefined);
			throw error;
		}
		if (parsedUpdate.wantsHelp) {
			printHelp();
			return { exitCode: 0, action: "help" };
		}
		const desktopSpecifier = await updateDesktopChannel(paths, options, parsedUpdate);
		await clearCache(paths, parsedUpdate.dryRun, false, desktopSpecifier);
		log(`\n${parsedUpdate.dryRun ? "Dry run complete." : "Cache cleared."} Restart OpenCode to install the latest plugin.`);
		return {
			exitCode: 0,
			action: "update",
			dryRun: Boolean(parsedUpdate.dryRun),
		};
	}
	let parsed;
	try {
		parsed = parseCliArgs(split.argv);
	} catch (error) {
		// An unrecognized/conflicting flag gets the usage text on the way out;
		// the thrown error still fails the process.
		printHelp(split.argv.includes("--json") ? console.error : undefined);
		throw error;
	}
	if (parsed.wantsHelp) {
		printHelp();
		return { exitCode: 0, action: "help" };
	}
	if (parsed.wantsVersion) {
		const version = readPackageVersion();
		log(version);
		return { exitCode: 0, action: "version", version };
	}

	const { configMode, dryRun, skipCacheClear, pluginOnly } = parsed;
	const normalizeOptions = {
		baseDirectory: paths.configDir, cacheDirectory: paths.cacheDir,
		server: parsed.server, tui: parsed.tui, desktop: parsed.desktop, v2: parsed.v2,
	};
	if (parsed.v2) {
		const jsonc = existsSync(paths.jsoncConfigPath);
		const configPath = jsonc ? paths.jsoncConfigPath : paths.configPath;
		const jsoncError = `OpenCode config exists at ${paths.jsoncConfigPath}; edit its plugins list directly instead of writing a second config file.`;
		if (jsonc && existsSync(paths.configPath)) throw new Error(jsoncError);
		const document = existsSync(configPath) ? await readJsonDocument(configPath) : undefined;
		const existing = document ? document.value : {};
		if (!isPlainObject(existing)) throw new Error("OpenCode config root must be an object");
		if (Array.isArray(existing.plugin) && existing.plugin.length > 0) {
			throw new Error("OpenCode V1 plugin entries are present. Use a separate V2 config or migrate them manually; --v2 will not remove your V1 registration.");
		}
		// Same engine-key drop as the V1 merge: `__proto__`/`constructor`/
		// `prototype` arrive as own data keys via spread and would land in the
		// written file verbatim.
		const next = Object.fromEntries(
			Object.entries(existing).filter(([key]) => !isUnsafeMergeKey(key)),
		);
		const desktop = await selectDesktopChannel(existing.plugins, paths, options, parsed);
		if (jsonc && !desktop.managed && !parsed.desktop) throw new Error(jsoncError);
		next.plugins = normalizePluginList(desktop.list, log, { ...normalizeOptions, desktopSpecifier: desktop.specifier });
		next.$schema ??= "https://opencode.ai/config.json";
		const cli = existsSync(paths.cliConfigPath) ? await readJson(paths.cliConfigPath) : undefined;
		if (cli !== undefined && !isPlainObject(cli)) throw new Error("OpenCode CLI config root must be an object");
		const nextCli = mergeTuiConfig(cli, log, normalizeOptions);
		const configChanged = formatJson(existing) !== formatJson(next);
		const cliChanged = nextCli !== undefined && formatJson(nextCli) !== formatJson(cli);
		if (configChanged) {
			const text = document && (desktop.managed || parsed.desktop)
				? formatDesktopDocument(document, desktop, next) : formatJson(next);
			if (dryRun) log(`[dry-run] Would register V2 plugin in ${configPath}`);
			else {
				if (document) await backupConfig(configPath, false);
				await writeFileAtomic(configPath, text);
			}
		}
		if (cliChanged) {
			if (dryRun) log(`[dry-run] Would register V2 TUI plugin in ${paths.cliConfigPath}`);
			else {
				if (cli !== undefined) await backupConfig(paths.cliConfigPath, false);
				await writeFileAtomic(paths.cliConfigPath, formatJson(nextCli));
			}
		}
		if (!skipCacheClear) await clearCacheTargets(paths, desktopCacheTargets(paths, desktop.specifier), dryRun);
		log(dryRun ? "V2 registration dry run complete." : "V2 plugin registered.");
		return { exitCode: 0, action: "install", dryRun: Boolean(dryRun), configMode: "v2", pluginOnly, wrote: !dryRun && (configChanged || cliChanged) };
	}
	// On the V1 path OpenCode reads opencode.jsonc as a sibling of
	// opencode.json. When the .json file is absent but the .jsonc twin exists,
	// that file is the user's effective config: writing a fresh opencode.json
	// beside it would silently shadow (or conflict with) what OpenCode actually
	// loads, so merge into the .jsonc and announce the retarget. The --v2
	// branch above keeps preferring an existing .jsonc by refusing to create a
	// second config next to it.
	const v1ConfigPath = !existsSync(paths.configPath) && existsSync(paths.jsoncConfigPath)
		? paths.jsoncConfigPath
		: paths.configPath;
	if (v1ConfigPath !== paths.configPath) {
		log(`Using existing ${v1ConfigPath}: opencode.json is absent and the .jsonc sibling is the effective OpenCode config.`);
	}
	const effectiveConfigMode = pluginOnly ? "plugin-only" : configMode;
	const requiredTemplatePaths = pluginOnly
		? []
		: configMode === "modern"
			? [paths.modernTemplatePath]
			: configMode === "legacy"
				? [paths.legacyTemplatePath]
				: [paths.modernTemplatePath, paths.legacyTemplatePath];

	for (const templatePath of requiredTemplatePaths) {
		if (!existsSync(templatePath)) {
			throw new Error(`Config template not found at ${templatePath}`);
		}
	}

	const template = pluginOnly
		? { $schema: "https://opencode.ai/config.json", plugin: [CORE_PACKAGE_NAME] }
		: await loadTemplate(configMode, paths);
	template.plugin = [CORE_PACKAGE_NAME];
	const modelKeysToRemove = new Set(STALE_MANAGED_MODEL_KEYS);
	if (!pluginOnly && configMode === "modern") {
		for (const key of getTemplateModelKeys(await readJson(paths.legacyTemplatePath))) {
			modelKeysToRemove.add(key);
		}
	}
	if (!pluginOnly && configMode === "legacy") {
		for (const key of getTemplateModelKeys(await readJson(paths.modernTemplatePath))) {
			modelKeysToRemove.add(key);
		}
	}

	let existingConfig;
	if (existsSync(v1ConfigPath)) {
		try {
			const existing = await readJson(v1ConfigPath);
			if (!isPlainObject(existing)) {
				throw new Error("config root must be a JSON object");
			}
			existingConfig = existing;
		} catch (error) {
			// An existing config that still cannot be parsed is NEVER replaced:
			// the template overwrite would destroy whatever the file held, and
			// a .bak copy is not a substitute for keeping the original in place.
			throw new Error(
				`Could not parse existing config at ${v1ConfigPath} (${formatErrorForLog(error)}). ` +
					"Refusing to overwrite it; the file was left unchanged. Fix or remove it and rerun the installer.",
			);
		}
	} else {
		log("No existing config found. Creating new global config.");
	}

	let existingTuiConfig;
	if (existsSync(paths.tuiConfigPath)) {
		try {
			const existing = await readJson(paths.tuiConfigPath);
			if (!isPlainObject(existing)) {
				throw new Error("TUI config root must be a JSON object");
			}
			existingTuiConfig = existing;
		} catch (error) {
			throw new Error(
				`Could not parse existing TUI config at ${paths.tuiConfigPath} (${formatErrorForLog(error)}). ` +
					"Refusing to overwrite it; the file was left unchanged. Fix or remove it and rerun the installer.",
			);
		}
	} else if (parsed.tui) {
		log("No existing TUI config found. Creating new global TUI config.");
	}
	// A tui.jsonc twin is shadow configuration: OpenCode loads tui.json, so
	// whatever is in the .jsonc file never takes effect. Surface it instead
	// of silently merging beside (or over) a file the user may be editing.
	if (existsSync(paths.tuiJsoncPath)) {
		log(
			`Note: ${paths.tuiJsoncPath} exists, but OpenCode loads ${basename(paths.tuiConfigPath)}; ` +
				"the JSONC twin is left unchanged and TUI settings are written to tui.json.",
		);
	}

	let nextConfig;
	if (existingConfig !== undefined) {
		// Spreads copy `__proto__`/`constructor`/`prototype` as own data
		// properties rather than polluting the prototype, but they still land
		// in the written file; engine-internal names are never usable config
		// keys, so they are dropped outright.
		const merged = Object.fromEntries(
			Object.entries(existingConfig).filter(([key]) => !isUnsafeMergeKey(key)),
		);
		merged.plugin = normalizePluginList(existingConfig.plugin, log, normalizeOptions);
		if (!pluginOnly) {
			// Catalog modes own the OpenAI credential surface: leftover
			// config-level apiKey/baseURL entries would shadow the OAuth
			// provider the catalog wires, so they are removed and named rather
			// than silently carried into the merged file.
			const droppedTopLevelKeys = Object.keys(merged).filter((key) => key === "apiKey" || key === "baseURL");
			for (const key of droppedTopLevelKeys) {
				delete merged[key];
			}
			if (droppedTopLevelKeys.length > 0) {
				log(
					`Warning: config-level field(s) ${droppedTopLevelKeys.join(", ")} in ${v1ConfigPath} are managed ` +
						"OpenAI credential fields; the catalog replaces them and they will be removed.",
				);
			}
			if (existingConfig.provider !== undefined && existingConfig.provider !== null && !isPlainObject(existingConfig.provider)) {
				// `typeof [] === "object"` let an array provider through and
				// produced {"0": ..., "1": ...} junk keys; only a plain object
				// can merge, anything else is replaced but never silently.
				log(
					`Warning: existing "provider" in ${v1ConfigPath} is not a JSON object; ` +
						"its value cannot be merged, so the managed provider catalog replaces it.",
				);
			}
			const provider = isPlainObject(existingConfig.provider)
				? Object.fromEntries(
						Object.entries(existingConfig.provider).filter(([key]) => !isUnsafeMergeKey(key)),
					)
				: {};
			provider.openai = mergeOpenaiProvider(existingConfig.provider?.openai, template.provider?.openai, {
				modelKeysToRemove,
				onNotice: log,
			});
			merged.provider = provider;
		}
		nextConfig = merged;
	} else {
		nextConfig = pluginOnly
			? { $schema: template.$schema, plugin: [CORE_PACKAGE_NAME] }
			: template;
		nextConfig.plugin = normalizePluginList(nextConfig.plugin, log, normalizeOptions);
	}

	const nextTuiConfig = mergeTuiConfig(existingTuiConfig, log, normalizeOptions);

	// JSON cannot express Infinity/NaN: a user who wrote `1e400` (which parses
	// to Infinity) would get `"null"` written back with no explanation. Name
	// each affected key path rather than silently degrading the value.
	for (const [target, filePath] of [
		[nextConfig, v1ConfigPath],
		[nextTuiConfig, paths.tuiConfigPath],
	]) {
		for (const keyPath of findNonFiniteNumberPaths(target)) {
			log(
				`Warning: ${keyPath} in ${filePath} is not a finite number; ` +
					"JSON cannot represent it and it will be written as null.",
			);
		}
	}

	const unregisteredCheckout = findUnregisteredLocalCheckout(nextConfig.plugin, paths.originHistoryPath, {
		baseDirectory: paths.configDir,
		cacheDirectory: paths.cacheDir,
	});
	if (unregisteredCheckout) {
		log(
			`Note: this plugin last loaded from a checkout at ${unregisteredCheckout.root} on ${unregisteredCheckout.lastSeen}, ` +
			`which ${v1ConfigPath} does not register. Point the plugin entry back at that path if OpenCode should keep loading your own build.`,
		);
	}

	const configChanged = existingConfig === undefined || formatJson(existingConfig) !== formatJson(nextConfig);
	const tuiConfigChanged = nextTuiConfig !== undefined && formatJson(existingTuiConfig) !== formatJson(nextTuiConfig);
	// A JSONC config rewrites as plain JSON — the parse strips comments, so an
	// operator's notes are silently lost from the file even though a .bak
	// copy keeps them on disk. Say so before the rewrite instead of letting
	// the loss go unnoticed.
	let existingConfigHadComments = false;
	if (configChanged && existsSync(v1ConfigPath)) {
		try {
			existingConfigHadComments = jsoncContainsComments(await readFile(v1ConfigPath, "utf-8"));
		} catch {
			// The file raced away or became unreadable — the write path below
			// surfaces its own error; skip the comment probe.
		}
	}
	let existingTuiConfigHadComments = false;
	if (tuiConfigChanged && existsSync(paths.tuiConfigPath)) {
		try {
			existingTuiConfigHadComments = jsoncContainsComments(await readFile(paths.tuiConfigPath, "utf-8"));
		} catch {
			// Same as the main config: the write below surfaces its own error.
		}
	}
	let wrote = false;
	if (dryRun) {
		log(`[dry-run] ${configChanged ? "Would write" : "Would leave unchanged"} ${v1ConfigPath} using ${effectiveConfigMode} config`);
		log(`[dry-run] Diff for ${v1ConfigPath}:`);
		log(formatRedactedConfigDiff(existingConfig, nextConfig));
		if (existingConfigHadComments) {
			log(`[dry-run] Note: ${v1ConfigPath} contains comments that an actual install would not preserve; that install would create a backup containing them.`);
		}
		if (nextTuiConfig !== undefined) {
			log(`[dry-run] ${tuiConfigChanged ? "Would write" : "Would leave unchanged"} ${paths.tuiConfigPath}`);
			log(`[dry-run] Diff for ${paths.tuiConfigPath}:`);
			log(formatRedactedConfigDiff(existingTuiConfig, nextTuiConfig));
		}
		if (existingTuiConfigHadComments) {
			log(`[dry-run] Note: ${paths.tuiConfigPath} contains comments that an actual install would not preserve; that install would create a backup containing them.`);
		}
	} else {
		if (configChanged) {
			if (existsSync(v1ConfigPath)) {
				const backupPath = await backupConfig(v1ConfigPath, false);
				log(`Backup created: ${backupPath}`);
			}
			if (existingConfigHadComments) {
				log(`Note: ${v1ConfigPath} contains comments that the rewrite does not preserve; your notes remain in the .bak backup above.`);
			}
			await writeFileAtomic(v1ConfigPath, formatJson(nextConfig));
			wrote = true;
			log(`Wrote ${v1ConfigPath} (${effectiveConfigMode} config)`);
		} else {
			log(`Left ${v1ConfigPath} unchanged`);
		}
		if (tuiConfigChanged) {
			if (existsSync(paths.tuiConfigPath)) {
				const backupPath = await backupConfig(paths.tuiConfigPath, false);
				log(`Backup created: ${backupPath}`);
			}
			if (existingTuiConfigHadComments) {
				log(`Note: ${paths.tuiConfigPath} contains comments that the rewrite does not preserve; your notes remain in the .bak backup above.`);
			}
			await writeFileAtomic(paths.tuiConfigPath, formatJson(nextTuiConfig));
			wrote = true;
			log(`Wrote ${paths.tuiConfigPath} (TUI status plugin)`);
		} else {
			log(`Left ${paths.tuiConfigPath} unchanged`);
		}
	}

	await clearCache(paths, dryRun, skipCacheClear);

	log("\nDone. Restart OpenCode to (re)install the plugin.");
	log("Example: opencode");
	if (!pluginOnly && configMode === "modern") {
		log("Note: Modern config intentionally shows 15 base OAuth model entries; use the variant picker for reasoning presets.");
	}
	if (!pluginOnly && configMode === "legacy") {
		log("Note: Legacy config writes 84 explicit preset entries and is also safe for older OpenCode versions.");
	}
	if (!pluginOnly && configMode === "full") {
		log("Note: Full config installs both compact base models and explicit preset entries for direct selector IDs.");
	}

	return {
		exitCode: 0,
		action: "install",
		configMode: effectiveConfigMode,
		pluginOnly,
		configPath: v1ConfigPath,
		tuiConfigPath: paths.tuiConfigPath,
		dryRun: Boolean(dryRun),
		wrote,
	};
}

export const __test = {
	ORIGIN_HISTORY_FILE_NAME,
	UNSAFE_MERGE_KEYS,
	buildPaths,
	backupConfig,
	classifyPluginEntry,
	desktopChannel,
	detectDesktopVersion,
	copyFileWithWindowsRetry,
	findKeychainMigratedSibling,
	findNonFiniteNumberPaths,
	findStandaloneProjectRoot,
	findUnregisteredLocalCheckout,
	formatConfigDiff,
	formatRedactedConfigDiff,
	getStandaloneProjectStorageKey,
	getStandaloneStoragePath,
	isKeychainMigratedBackupPath,
	isUnsafeMergeKey,
	jsoncContainsComments,
	mergeFullTemplate,
	mergeOpenaiProvider,
	mergeTuiConfig,
	normalizePluginList,
	parseCliArgs,
	parseJsonc,
	parseStandaloneArgs,
	readJson,
	readStandaloneStorage,
	removeWithWindowsRetry,
	resolvePerProjectAccounts,
	resolveStandaloneStorage,
	resolveStandaloneStorageFile,
	runStandaloneCommand,
	sanitizeJsonReadError,
	specialFileError,
	splitCommandArgv,
	stripJsonComments,
	stripJsonTrailingCommas,
	writeFileAtomic,
	renameWithWindowsRetry,
	resolveHomeDirectory,
};
