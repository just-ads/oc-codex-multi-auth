import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runStandaloneCommand } from "../packages/cli/scripts/install-oc-codex-multi-auth-core.js";
import { runCleanup } from "../packages/cli/scripts/cleanup.js";
import * as identity from "../packages/core/lib/native-codex-identity.js";

const listPath = "/api/credential";
const workspace = "FAKE_WORKSPACE";
const protectedSeat = "FAKE_POOLED_SEAT";
const nativeLabel = "FAKE_NATIVE_LABEL";
const nativeRefresh = "FAKE_NATIVE_REFRESH";
const poolEmail = "pool@example.invalid";
const poolRefresh = "FAKE_POOL_REFRESH";
const apiKey = "FAKE_API_KEY";

function accessToken(seat?: string, signature = "FAKE_NATIVE_SIGNATURE") {
	const payload = Buffer.from(JSON.stringify({
		"https://api.openai.com/auth": {
			chatgpt_account_id: workspace,
			chatgpt_account_user_id: seat,
		},
	})).toString("base64url");
	return `header.${payload}.${signature}`;
}

const poolAccount = {
	accountId: workspace,
	accountUserId: protectedSeat,
	email: poolEmail,
	refreshToken: poolRefresh,
	accessToken: accessToken(protectedSeat, "FAKE_POOL_SIGNATURE"),
	addedAt: 0,
	lastUsed: 0,
};

function oauthCredential(id: string, seat?: string) {
	return {
		id,
		integrationID: "openai",
		label: `${nativeLabel} native@example.invalid`,
		active: false,
		value: {
			type: "oauth",
			methodID: "chatgpt-browser",
			access: accessToken(seat),
			refresh: nativeRefresh,
			expires: 2_000_000_000_000,
		},
	};
}

const first = oauthCredential("cred_A", "FAKE_ORPHAN_A");
const second = oauthCredential("cred_B", "FAKE_ORPHAN_B");
const third = oauthCredential("cred_C", "FAKE_ORPHAN_C");
const protectedCredential = oauthCredential("cred_pooled", protectedSeat);
const unknownCredential = oauthCredential("cred_unknown");
const keyCredential = { ...first, id: "cred_key", value: { type: "key", key: apiKey } };
const unrelatedCredential = { ...first, id: "cred_other_provider", integrationID: "other-provider" };
const unrelatedMethod = { ...first, id: "cred_other_method", value: { ...first.value, methodID: "other-oauth" } };

function credentials(...records: unknown[]) {
	return JSON.stringify({ data: records });
}

function fixture(initialList: string, selection = "") {
	const scanPools = vi.fn(async () => ({ accounts: [poolAccount], scope: "global" }));
	const api = vi.fn(async (method: string, path: string) => {
		if (method === "GET" && path === listPath) return initialList;
		if (method === "DELETE" && path.startsWith(`${listPath}/`)) return "";
		throw new Error("Unexpected mock API request");
	});
	const choose = vi.fn(async () => selection);
	const write = vi.fn((_message: string) => {});
	return {
		api, scanPools,
		choose,
		output: () => write.mock.calls.map(([message]) => message).join("\n"),
		run: (...argv: string[]) => runCleanup(argv, { scanPools, api, choose, write, identity }),
		deletions: () => api.mock.calls.filter(([method]) => method === "DELETE"),
	};
}

describe("native Codex credential cleanup", () => {
	it("previews all eight outside credentials alongside five fully corroborated organization seats", async () => {
		const pooled = Array.from({ length: 5 }, (_, i) => oauthCredential(`cred_p${i}`, `POOL_${i}`));
		const outside = Array.from({ length: 8 }, (_, i) => oauthCredential(`cred_x${i}`, `OUT_${Math.min(5, i)}`));
		const { scanPools, run, output, deletions } = fixture(credentials(...[...pooled, ...outside].map((r) => ({
			...r, value: { ...r.value, methodID: "codex-multi-0", refresh: `FAKE_REFRESH_${r.id}` },
		}))));
		scanPools.mockResolvedValue({ scope: "fixture", accounts: pooled.map((_, i) => ({ ...poolAccount,
			organizationId: "FAKE_ORG", accountUserId: `POOL_${i}`, accessToken: accessToken(`POOL_${i}`, "POOL"),
		})) });
		await run();
		expect(output().match(/^\d+\. (\w+)/gm)).toEqual(outside.map((r, i) => `${i + 1}. ${r.id}`));
		expect(output()).toContain("In visible pools: 5; unconfirmed: 0; candidates: 8");
		const repeated = output().split("\n").filter((line) => line.includes("duplicate seat"));
		expect(repeated).toHaveLength(3);
		expect(repeated[0]).toMatch(/seat reference [0-9a-f]{12}\b/);
		expect(new Set(repeated.map((line) => line.match(/seat reference (\w+)/)?.[1])).size).toBe(1);
		expect(deletions()).toEqual([]);
	});
	it.each([["--yes"], ["--all"], ["--confirm", "--yes"]])("rejects unsupported flags before reading pools or credentials (%s)", async (...flags) => {
		const { api, scanPools, run } = fixture(credentials(first), "1");
		expect((await run(...flags)).exitCode).toBe(1);
		expect(scanPools).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();
	});

	it.each(["", "*", "1-2", "1 1", "ALL", "all 1"])("never signs out for an empty or invalid selection (%s)", async (selection) => {
		const { run, deletions } = fixture(credentials(first, second), selection);
		await run("--confirm");
		expect(deletions()).toHaveLength(0);
	});
	it("does not remove if the seat is added to a visible pool during selection", async () => {
		const { scanPools, deletions, run } = fixture(credentials(first), "1");
		scanPools.mockResolvedValueOnce({ accounts: [], scope: "fixture" })
			.mockResolvedValueOnce({ accounts: [{ ...poolAccount, accountUserId: "FAKE_ORPHAN_A", accessToken: first.value.access }], scope: "fixture" });
		expect((await run("--confirm")).exitCode).toBe(1);
		expect(deletions()).toHaveLength(0);
	});

	it("protects duplicate pooled seats and seats with conflicting service routing metadata", async () => {
		const { choose, deletions, run, output } = fixture(credentials(protectedCredential, { ...protectedCredential, id: "duplicate" }, second,
			{ ...second, id: "conflict", value: { ...second.value, metadata: { accountID: "OTHER_WORKSPACE" } } }), "all");
		await run("--confirm");
		expect(output()).toContain("In visible pools: 2; unconfirmed: 2; candidates: 0");
		expect(choose).not.toHaveBeenCalled();
		expect(deletions()).toHaveLength(0);
	});
	it.each([
		{ organizationId: "FAKE_ORG", accountUserId: undefined },
		{ organizationId: "FAKE_ORG", accountId: "OTHER_WORKSPACE" },
		{ organizationId: "FAKE_ORG", accountIdSource: "org" },
		{ accountIdSource: "manual" },
	])("does not offer logins when a pool override is uncertain (%o)", async (override) => {
		const { run, output, scanPools } = fixture(credentials(first));
		scanPools.mockResolvedValue({ accounts: [{ ...poolAccount, ...override }], scope: "fixture" });
		await run();
		expect(output()).toContain("In visible pools: 0; unconfirmed: 1; candidates: 0");
	});
	it("all selects the original per-credential IDs, not new logins or all members of a seat", async () => {
		const duplicate = { ...first, id: "duplicate" };
		const added = { ...first, id: "added" };
		const { run, api, deletions, scanPools } = fixture(credentials(added, duplicate), "all");
		api.mockResolvedValueOnce(credentials(first, duplicate)).mockResolvedValueOnce(credentials(duplicate, added, first));
		expect((await run("--confirm")).exitCode).toBe(0);
		expect(deletions()).toEqual([["DELETE", `${listPath}/${first.id}`], ["DELETE", `${listPath}/${duplicate.id}`]]);
		expect(scanPools).toHaveBeenCalledTimes(3);
	});

	it.skipIf(process.platform === "win32")("uses the same CLI context for GET and bodyless DELETE (fake executable)", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cleanup-cli-"));
		try {
			const executable = join(dir, "opencode");
			await writeFile(executable, `#!${process.execPath}\nconst fs = require('node:fs');\n` +
				`fs.appendFileSync('calls', JSON.stringify(process.argv.slice(2)) + '\\n');\n` +
				`if (process.argv[3] === 'get') process.stdout.write(${JSON.stringify(credentials(first))});`, { mode: 0o700 });
			const result = await runStandaloneCommand("cleanup", ["--confirm"], {
				home: dir, projectDir: dir, env: { PATH: dir }, write: vi.fn(), choose: async () => "1", identity,
			});
			expect(result.exitCode).toBe(0);
			const get = ["api", "get", listPath, "--log-level", "none"];
			expect((await readFile(join(dir, "calls"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))).toEqual([
				get, get, ["api", "delete", `${listPath}/${first.id}`, "--log-level", "none"],
			]);
		} finally { await rm(dir, { recursive: true, force: true }); }
	});

	it("previews without prompting or deleting and redacts native and pool secrets", async () => {
		const { api, choose, output, run } = fixture(credentials(
			protectedCredential, unknownCredential, keyCredential, unrelatedCredential, unrelatedMethod, first,
		));

		await run();

		expect(api.mock.calls).toEqual([["GET", listPath]]);
		expect(choose).not.toHaveBeenCalled();
		expect(output().match(/^\s*\d+\.\s+\S+/gm)).toEqual(["1. cred_A"]);
		expect(output()).toContain("In visible pools: 1; unconfirmed: 1; candidates: 1");
		for (const secret of [nativeLabel, "native@example.invalid", first.value.access, nativeRefresh,
			poolEmail, poolAccount.accessToken, poolRefresh, apiKey]) {
			expect(output()).not.toContain(secret);
		}
	});

	it("offers only known orphaned Codex OAuth credentials for explicit selection", async () => {
		const { choose, deletions, run } = fixture(credentials(
			protectedCredential, unknownCredential, keyCredential, unrelatedCredential, unrelatedMethod, first,
		), "1");

		await run("--confirm");

		expect(choose).toHaveBeenCalledTimes(1);
		expect(deletions()).toEqual([["DELETE", `${listPath}/${first.id}`]]);
	});

	it("deletes only the explicitly selected preview row after a fresh listing", async () => {
		const { api, choose, run } = fixture(credentials(first, second), "2");
		api.mockResolvedValueOnce(credentials(first, second)).mockResolvedValueOnce(credentials(second, first));

		await run("--confirm");

		expect(choose).toHaveBeenCalledTimes(1);
		expect(api.mock.calls).toEqual([["GET", listPath], ["GET", listPath], ["DELETE", `${listPath}/${second.id}`]]);
	});

	it("refuses to delete a selected credential whose seat changed since preview", async () => {
		const { api, deletions, run } = fixture(credentials(first), "1");
		api.mockResolvedValueOnce(credentials(first))
			.mockResolvedValueOnce(credentials(oauthCredential(first.id, "FAKE_DIFFERENT_ORPHAN")));

		const result = await run("--confirm");

		expect(result.exitCode).toBeGreaterThan(0);
		expect(api.mock.calls).toEqual([["GET", listPath], ["GET", listPath]]);
		expect(deletions()).toEqual([]);
	});

	it("rejects the entire selection if any number is outside the selectable preview", async () => {
		const { deletions, run } = fixture(credentials(first, protectedCredential, unknownCredential), "1 2");

		const result = await run("--confirm");

		expect(result.exitCode).toBeGreaterThan(0);
		expect(deletions()).toEqual([]);
	});

	it("stops on the first DELETE failure and reports how many deletions succeeded", async () => {
		const listing = credentials(first, second, third);
		const { api, deletions, output, run } = fixture(listing, "1 2 3");
		api.mockImplementation(async (method, path) => {
			if (method === "GET") return listing;
			if (path === `${listPath}/${second.id}`) throw new Error(nativeRefresh);
			return "";
		});

		const result = await run("--confirm");

		expect(result.exitCode).toBeGreaterThan(0);
		expect(deletions()).toEqual([["DELETE", `${listPath}/${first.id}`], ["DELETE", `${listPath}/${second.id}`]]);
		expect(output()).toMatch(/\bconfirmed sign-outs:\s*1\b/i);
		expect(output()).not.toContain(nativeRefresh);
	});

	it("reports listing exceptions without echoing potentially secret API output", async () => {
		const { api, choose, deletions, output, run } = fixture(credentials(first), "1");
		const message = `FAKE_API_STDERR ${nativeLabel} ${poolEmail} ${nativeRefresh} ${first.value.access}`;
		api.mockRejectedValueOnce(Object.assign(new Error(message), { stdout: message, stderr: message }));

		const result = await run("--confirm");

		expect(result.exitCode).toBeGreaterThan(0);
		expect(choose).not.toHaveBeenCalled();
		expect(deletions()).toEqual([]);
		expect(output()).not.toBe("");
		for (const secret of ["FAKE_API_STDERR", nativeLabel, poolEmail, nativeRefresh, first.value.access]) {
			expect(output()).not.toContain(secret);
		}
	});
});
