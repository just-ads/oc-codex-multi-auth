import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { CleanupPoolScanError, scanCleanupPools } from "./cleanup-pools.js";

const exec = promisify(execFile);
const warning = "Outside visible pools does not mean previously removed: these may be independent, active logins. Other homes, machines, custom pools, keychain-only accounts and unvisited legacy projects are not covered.";
const help = `Usage: oc-codex-multi-auth cleanup [--confirm]
Preview only by default. With --confirm, enter row numbers in the terminal or type all to select every candidate in that preview. No ranges, --all or --yes.
Counts cover known OpenAI Codex OAuth logins: in visible pools, unconfirmed, or candidates. Candidates sharing a seat are marked as duplicates and can be selected separately. API keys and other integrations are never selected.
Uses OpenCode V2 CLI service discovery (no server override). Checks local global and namespaced project JSON pools, flagged stores and ancestor legacy files. Known OpenAI Codex OAuth logins need both workspace and member IDs; incomplete or conflicting pool identities can suppress candidates.
${warning}
Keychain mode, migration markers, pending writes and pool or service read errors stop cleanup. Before each logout the selected credential and visible pools are rechecked; there is no atomic cross-store transaction. Logging out a native credential can interrupt active use. No pool edits, rollback or automatic retry.`;

// Keep the cwd and environment fixed for every request. Neither child stream
// nor an execFile error (which contains both streams) may reach CLI output.
function serviceApi(env, cwd) {
	return async (method, path) => (await exec("opencode", ["api", method.toLowerCase(), path, "--log-level", "none"], {
		env, cwd, shell: false, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
	})).stdout;
}

async function chooseRows() {
	if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error();
	const terminal = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return await terminal.question("Enter row numbers separated by spaces, or type all for every candidate shown (Enter cancels): ");
	} finally { terminal.close(); }
}

const safeID = (id) => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(id);
const masked = (id) => `…${id.length > 4 ? id.slice(-4) : ""}`;
const ref = (value) => createHash("sha256").update(value).digest("hex").slice(0, 12);
const sameGrant = (a, b) => a.workspace === b.workspace && a.member === b.member && a.active === b.active && a.value.methodID === b.value.methodID && a.value.refresh === b.value.refresh && a.value.access === b.value.access;

function candidates(rows, accounts, { isNativeCodexMethod, nativeCodexClaims }) {
	const native = [];
	const ids = new Set();
	let known = 0;
	const uncertainSeats = new Set();
	for (const row of rows) {
		if (!row || typeof row.id !== "string" || ids.has(row.id) || typeof row.integrationID !== "string" || !row.value || typeof row.value.type !== "string") throw new Error();
		ids.add(row.id);
		const v = row.value;
		if (row.integrationID !== "openai" || v.type !== "oauth" || !isNativeCodexMethod(v.methodID)) continue;
		known++;
		if (!safeID(row.id) || typeof row.active !== "boolean" || typeof v.access !== "string" || !v.access || typeof v.refresh !== "string" || !v.refresh.trim() || !Number.isSafeInteger(v.expires) || v.expires < 0) continue;
		const { workspace, member } = nativeCodexClaims(v.access);
		if (!safeID(workspace) || !safeID(member)) continue;
		const key = JSON.stringify([workspace, member]);
		// OpenCode's browser/headless methods may separately route by
		// metadata.accountID. Do not trust a default JWT workspace over it,
		// or infer the meaning of metadata from an unfamiliar host version.
		if (v.metadata !== undefined && (!v.metadata || typeof v.metadata !== "object" || Array.isArray(v.metadata) ||
			Object.keys(v.metadata).some((k) => k !== "accountID" || v.metadata.accountID !== workspace))) {
			uncertainSeats.add(key);
			continue;
		}
		native.push({ id: row.id, key, workspace, member, value: v, active: row.active });
	}
	const protectedRows = accounts.map((account) => {
		const claims = nativeCodexClaims(account.accessToken);
		const corroborated = safeID(claims.workspace) && claims.workspace === account.accountId &&
			safeID(claims.member) && claims.member === account.accountUserId;
		const ambiguous = (account.organizationId && !corroborated) || account.accountIdSource === "org" || account.accountIdSource === "manual" ||
			(account.accountId && claims.workspace && account.accountId !== claims.workspace) ||
			(account.accountUserId && claims.member && account.accountUserId !== claims.member);
		return { account, ambiguous, workspace: account.accountId ?? claims.workspace, member: account.accountUserId ?? claims.member };
	});
	let inPool = 0;
	const outside = [];
	const counts = new Map();
	for (const n of native) {
		if (protectedRows.some((p) => p.account.refreshToken === n.value.refresh || p.account.accessToken === n.value.access ||
			(!p.ambiguous && p.workspace === n.workspace && p.member === n.member))) {
			inPool++;
			uncertainSeats.add(n.key); // Never offer a sibling of a grant matched by token alone.
		} else if (!protectedRows.some((p) => p.ambiguous ||
			((!safeID(p.workspace) || p.workspace === n.workspace) && (!safeID(p.member) || p.member === n.member)))) {
			outside.push(n);
			counts.set(n.key, (counts.get(n.key) ?? 0) + 1);
		}
	}
	const preview = outside.filter((n) => !uncertainSeats.has(n.key));
	return { preview, counts, inPool, unconfirmed: known - inPool - preview.length };
}

export async function runCleanup(argv, options = {}) {
	const write = options.write ?? console.log;
	const done = (exitCode) => ({ action: "cleanup", exitCode });
	if (argv.length === 1 && ["-h", "--help"].includes(argv[0])) { write(help); return done(0); }
	if (argv.length && (argv.length !== 1 || argv[0] !== "--confirm")) { write(help); return done(1); }
	const cwd = options.projectDir ?? process.cwd();
	const env = { ...(options.env ?? process.env) };
	const scan = options.scanPools ?? scanCleanupPools;
	const api = options.api ?? serviceApi(env, cwd);
	let completed = 0;
	let failure = "Could not load Codex identity support. Install matching CLI and Core packages.";
	try {
		const identity = options.identity ?? await import("@ads/oc-codex-multi-auth-core/native-codex-identity");
		async function snapshot(reportScope) {
			failure = "Visible pool scan failed or storage is unsupported; cannot classify native logins.";
			const pool = await scan({ home: options.home ?? homedir(), cwd, env });
			if (reportScope) write(pool.scope);
			failure = "OpenCode V2 credential list failed or returned an unexpected response.";
			const { data } = JSON.parse(await api("GET", "/api/credential"));
			if (!Array.isArray(data)) throw new Error();
			return candidates(data, pool.accounts, identity);
		}
		write(warning);
		const { preview, counts, inPool, unconfirmed } = await snapshot(true);
		write(`Known Codex OAuth logins — In visible pools: ${inPool}; unconfirmed: ${unconfirmed}; candidates: ${preview.length}.`);
		preview.forEach((n, index) => write(`${index + 1}. ${n.id}${n.active ? " (active)" : ""}  workspace ${masked(n.workspace)}  member ${masked(n.member)}  seat reference ${ref(n.key)}${counts.get(n.key) > 1 ? " (duplicate seat)" : ""}`));
		if (!preview.length || !argv.length) {
			write(preview.length ? "No changes made. Use cleanup --confirm to select logins in a fresh preview." : "No changes made.");
			return done(0);
		}
		failure = "Explicit selection in an interactive terminal is required.";
		const answer = (await (options.choose ?? chooseRows)()).trim();
		if (!answer) { write("Cancelled; no changes made."); return done(0); }
		const selected = answer === "all" ? preview : answer.split(/\s+/).map((s) => /^[1-9]\d*$/.test(s) && preview[Number(s) - 1]);
		failure = "Invalid selection: enter distinct row numbers from this preview or type all.";
		if (selected.some((n) => !n) || new Set(selected).size !== selected.length) throw new Error();
		for (const n of selected) {
			const current = (await snapshot(false)).preview.find((c) => c.id === n.id);
			failure = "Selected login changed or is no longer a candidate. Run a fresh preview.";
			if (!current || !sameGrant(n, current)) throw new Error();
			failure = "OpenCode logout did not return a confirmed success. Check a fresh preview before retrying.";
			const body = await api("DELETE", `/api/credential/${n.id}`);
			if (body.trim() !== "") throw new Error(); // credential.remove: HTTP 204
			completed++;
			write(`Signed out ${n.id}.`);
		}
		return done(0);
	} catch (error) {
		if (error instanceof CleanupPoolScanError) failure = error.message;
		write(`Cleanup stopped: ${failure} Confirmed sign-outs: ${completed}.`);
		return done(1);
	}
}
