import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

// Mirror core's storage paths without loading its migrating storage readers.
const ACCOUNTS_FILE = "oc-codex-multi-auth-accounts.json";
const LEGACY_ACCOUNTS_FILE = "openai-codex-accounts.json";
const FLAGGED_FILE = "oc-codex-multi-auth-flagged-accounts.json";
const LEGACY_FLAGGED_FILE = "openai-codex-flagged-accounts.json";
const LEGACY_BLOCKED_FILE = "openai-codex-blocked-accounts.json";
const MAIN_VERSIONS = [1, 3];
const FLAGGED_VERSIONS = [1];
const LEGACY_POOL_FILES = [
	[LEGACY_ACCOUNTS_FILE, MAIN_VERSIONS],
	[LEGACY_FLAGGED_FILE, FLAGGED_VERSIONS],
	[LEGACY_BLOCKED_FILE, FLAGGED_VERSIONS],
];
const POOL_FILES = [[ACCOUNTS_FILE, MAIN_VERSIONS], [FLAGGED_FILE, FLAGGED_VERSIONS], ...LEGACY_POOL_FILES];
const IDENTITY_FIELDS = ["accountId", "accountUserId", "organizationId", "accountIdSource", "accessToken", "email"];
const SCOPE = "Pool coverage: global and visible project JSON stores (including flagged and blocked), plus legacy stores from the working directory up to home or filesystem root.";

const SCAN_LOCATIONS = new Set(["keychain", "paths", "global", "projects", "project", "working-directory legacy"]);
const SCAN_REASONS = {
	KEYCHAIN_ENABLED: "CODEX_KEYCHAIN=1; this scan cannot verify OS keychain coverage",
	KEYCHAIN_MARKER: "keychain migration marker exists; JSON cannot establish complete coverage",
	INVALID_PATH: "absolute home and working directories are required",
	UNREADABLE_PATH: "home or working directory could not be resolved",
	DIRECTORY_STAT: "directory could not be inspected",
	DIRECTORY_TYPE: "expected a directory, not a link or special file",
	DIRECTORY_LIST: "directory could not be listed",
	PROJECT_STAT: "project entry could not be inspected",
	UNREADABLE_POOL: "account file could not be read as a regular file",
	INVALID_JSON: "account file is not valid JSON",
	UNSUPPORTED_FORMAT: "unsupported account file format",
	INVALID_ROW: "account file contains an invalid row",
	INVALID_IDENTITY: "account row contains an invalid identity field",
	PENDING_WRITE: "pending refresh or storage write prevents a complete scan",
	UNKNOWN: "coverage could not be verified",
};

export class CleanupPoolScanError extends Error {
	constructor(code, location) {
		// Only fixed strings can reach CLI output through this error type.
		const safeCode = typeof code === "string" && Object.hasOwn(SCAN_REASONS, code) ? code : "UNKNOWN";
		const safeLocation = SCAN_LOCATIONS.has(location) ? location : "paths";
		super(`Cannot safely scan visible Codex pools (${safeLocation}): ${SCAN_REASONS[safeCode]}.`);
		this.name = "CleanupPoolScanError";
		this.code = safeCode;
	}
}

async function listDirectory(path, location, optional) {
	let stat;
	try {
		stat = await lstat(path);
	} catch (error) {
		if (optional && error?.code === "ENOENT") return [];
		throw new CleanupPoolScanError("DIRECTORY_STAT", location);
	}
	if (!stat.isDirectory()) {
		throw new CleanupPoolScanError("DIRECTORY_TYPE", location);
	}
	try {
		return await readdir(path);
	} catch {
		throw new CleanupPoolScanError("DIRECTORY_LIST", location);
	}
}

async function readPool(path, versions, location) {
	let bytes;
	try {
		const stat = await lstat(path);
		if (!stat.isFile()) throw new Error();
		// Do not follow symlinks or block on a FIFO swapped in after lstat.
		const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const opened = await file.stat();
			if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error();
			bytes = await file.readFile();
		} finally {
			await file.close();
		}
	} catch {
		throw new CleanupPoolScanError("UNREADABLE_POOL", location);
	}

	let data;
	try {
		data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		// JSON.parse errors can contain excerpts of token-bearing input.
		throw new CleanupPoolScanError("INVALID_JSON", location);
	}
	if (!versions.includes(data?.version) || !Array.isArray(data.accounts)) {
		throw new CleanupPoolScanError("UNSUPPORTED_FORMAT", location);
	}
	if (data.accounts.some((row) => !row || typeof row !== "object" || Array.isArray(row) ||
		typeof row.refreshToken !== "string" || !row.refreshToken.trim())) {
		throw new CleanupPoolScanError("INVALID_ROW", location);
	}
	if (data.accounts.some((row) => IDENTITY_FIELDS.some((field) => Object.hasOwn(row, field) && typeof row[field] !== "string"))) {
		throw new CleanupPoolScanError("INVALID_IDENTITY", location);
	}
	return data.accounts;
}

async function collectPools(path, entries, files, location, accounts) {
	for (const [file, versions] of files) {
		const pending = `${file}.refresh.pending`;
		if (entries.some((name) => name === `${file}.migrated-to-keychain` || name.startsWith(`${file}.migrated-to-keychain.`))) {
			throw new CleanupPoolScanError("KEYCHAIN_MARKER", location);
		}
		if (entries.some((name) => name === pending || name.startsWith(`${pending}.`) ||
			name === `${file}.refresh.lock` || name === `${file}.transaction.lock` ||
			(name.startsWith(`${file}.`) && name.endsWith(".tmp")))) {
			throw new CleanupPoolScanError("PENDING_WRITE", location);
		}
		if (entries.includes(file)) {
			for (const row of await readPool(join(path, file), versions, location)) accounts.push(row);
		}
	}
}

/**
 * Raw rows are sensitive; callers must not log them. This is not an inventory
 * of other worktrees' legacy files, explicit overrides, or OS keychain entries.
 */
export async function scanCleanupPools({ home, cwd, env = process.env }) {
	if (env.CODEX_KEYCHAIN === "1") {
		throw new CleanupPoolScanError("KEYCHAIN_ENABLED", "keychain");
	}
	if (typeof home !== "string" || !isAbsolute(home) || typeof cwd !== "string" || !isAbsolute(cwd)) {
		throw new CleanupPoolScanError("INVALID_PATH", "paths");
	}
	let homeDir, cwdDir;
	try {
		// Canonicalize both ends so a symlinked HOME still bounds the walk.
		[homeDir, cwdDir] = await Promise.all([realpath(home), realpath(cwd)]);
		if (!(await lstat(homeDir)).isDirectory() || !(await lstat(cwdDir)).isDirectory()) throw new Error();
	} catch {
		throw new CleanupPoolScanError("UNREADABLE_PATH", "paths");
	}

	const accounts = [];
	const globalDir = join(homeDir, ".opencode");
	const globalEntries = await listDirectory(globalDir, "global", true);
	await collectPools(globalDir, globalEntries, POOL_FILES, "global", accounts);

	if (globalEntries.includes("projects")) {
		const projectsDir = join(globalDir, "projects");
		const projects = await listDirectory(projectsDir, "projects", false);
		for (const name of projects.sort()) {
			const path = join(projectsDir, name);
			let stat;
			try {
				stat = await lstat(path);
			} catch {
				throw new CleanupPoolScanError("PROJECT_STAT", "project");
			}
			if (stat.isFile()) continue;
			const entries = await listDirectory(path, "project", false);
			await collectPools(path, entries, POOL_FILES, "project", accounts);
		}
	}

	for (let dir = cwdDir; dir !== homeDir && dir !== dirname(dir); dir = dirname(dir)) {
		const legacyDir = join(dir, ".opencode");
		const entries = await listDirectory(legacyDir, "working-directory legacy", true);
		await collectPools(legacyDir, entries, LEGACY_POOL_FILES, "working-directory legacy", accounts);
	}
	return { accounts, scope: SCOPE };
}
