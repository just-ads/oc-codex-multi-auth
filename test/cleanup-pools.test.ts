import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CleanupPoolScanError, scanCleanupPools } from "../packages/cli/scripts/cleanup-pools.js";

const main = "oc-codex-multi-auth-accounts.json";
const legacy = "openai-codex-accounts.json";
const flagged = "oc-codex-multi-auth-flagged-accounts.json";
const legacyFlagged = "openai-codex-flagged-accounts.json";
const blocked = "openai-codex-blocked-accounts.json";
const fakeRow = (i: number) => ({ refreshToken: `FAKE_REFRESH_${i}`, enabled: false, extension: i });
const scope = expect.stringMatching(/global and visible project JSON stores.*flagged and blocked.*working directory.*home or filesystem root/);

describe("scanCleanupPools", () => {
	let root: string;
	let home: string;
	let cwd: string;
	let globalDir: string;
	let projectDir: string;
	let legacyDir: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "cleanup-pools-"));
		home = join(root, "home");
		cwd = join(home, "cwd");
		globalDir = join(home, ".opencode");
		projectDir = join(globalDir, "projects", "FAKE_PROJECT_KEY");
		legacyDir = join(cwd, ".opencode");
		await mkdir(cwd, { recursive: true });
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	const scan = (env: Record<string, string> = {}) => scanCleanupPools({ home, cwd, env });

	it("returns raw rows from global, project, and working-directory legacy pools without migrating", async () => {
		await Promise.all([mkdir(projectDir, { recursive: true }), mkdir(legacyDir, { recursive: true })]);
		const legacyJson = `\uFEFF${JSON.stringify({ version: 1, accounts: [fakeRow(4)] })}`;
		await Promise.all([
			writeFile(join(globalDir, main), JSON.stringify({ version: 3, accounts: [fakeRow(1)] })),
			writeFile(join(globalDir, legacy), JSON.stringify({ version: 1, accounts: [fakeRow(2)] })),
			writeFile(join(projectDir, main), JSON.stringify({ version: 3, accounts: [fakeRow(3), fakeRow(3)] })),
			writeFile(join(legacyDir, legacy), legacyJson),
			writeFile(join(globalDir, "projects", "README.txt"), "not a pool"),
		]);
		await expect(scan({ CODEX_KEYCHAIN: "true", CODEX_AUTH_PER_PROJECT_ACCOUNTS: "0" })).resolves.toEqual({
			accounts: [fakeRow(1), fakeRow(2), fakeRow(3), fakeRow(3), fakeRow(4)], scope,
		});
		await expect(readFile(join(legacyDir, legacy), "utf8")).resolves.toBe(legacyJson);
		await expect(readFile(join(legacyDir, main), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("permits absent pools and avoids recounting the global legacy pool when cwd is home", async () => {
		await expect(scan()).resolves.toEqual({ accounts: [], scope });
		await mkdir(globalDir);
		await writeFile(join(globalDir, legacy), JSON.stringify({ version: 1, accounts: [fakeRow(1)] }));
		await expect(scanCleanupPools({ home, cwd: home, env: {} })).resolves.toEqual({
			accounts: [fakeRow(1)], scope,
		});
	});

	it("covers flagged, legacy flagged and blocked V1 stores in both namespaces", async () => {
		await mkdir(projectDir, { recursive: true });
		let i = 0;
		for (const dir of [globalDir, projectDir]) {
			for (const file of [flagged, legacyFlagged, blocked]) {
				await writeFile(join(dir, file), JSON.stringify({ version: 1, accounts: [fakeRow(++i)] }));
			}
		}
		await expect(scan()).resolves.toEqual({ accounts: [1, 2, 3, 4, 5, 6].map(fakeRow), scope });
	});

	it("walks only cwd and its ancestors for legacy pools, stopping at home", async () => {
		const nested = join(cwd, "sub", "nested");
		const nestedDir = join(nested, ".opencode");
		const ignored = [join(root, ".opencode"), join(cwd, "sibling", ".opencode"), join(nested, "child", ".opencode")];
		await Promise.all([mkdir(legacyDir), mkdir(nestedDir, { recursive: true }), ...ignored.map((dir) => mkdir(dir, { recursive: true }))]);
		await Promise.all([
			...ignored.map((dir) => writeFile(join(dir, legacy), "not a pool")),
			writeFile(join(nestedDir, main), "not a legacy pool"),
			writeFile(join(nestedDir, legacy), JSON.stringify({ version: 1, accounts: [fakeRow(1)] })),
			writeFile(join(legacyDir, legacy), JSON.stringify({ version: 1, accounts: [fakeRow(2)] })),
			writeFile(join(legacyDir, blocked), JSON.stringify({ version: 1, accounts: [fakeRow(3)] })),
		]);
		await expect(scanCleanupPools({ home, cwd: nested, env: {} })).resolves.toEqual({
			accounts: [fakeRow(1), fakeRow(2), fakeRow(3)], scope,
		});
	});

	it.skipIf(process.platform === "win32")("stops at the resolved home when home is a symlink", async () => {
		const homeLink = join(root, "home-link");
		const outside = join(root, ".opencode");
		await mkdir(outside);
		await writeFile(join(outside, legacy), "not a pool");
		await symlink(home, homeLink);
		await expect(scanCleanupPools({ home: homeLink, cwd, env: {} })).resolves.toEqual({ accounts: [], scope });
	});

	it("refuses keychain coverage without inspecting JSON", async () => {
		await writeFile(globalDir, "not a directory");
		await expect(scan({ CODEX_KEYCHAIN: "1" })).rejects.toMatchObject({
			name: "CleanupPoolScanError", code: "KEYCHAIN_ENABLED", message: expect.stringMatching(/CODEX_KEYCHAIN=1.*cannot verify OS keychain coverage/),
		});
	});

	it.each([
		`${main}.refresh.pending`, `${main}.refresh.pending.FAKE_HASH`,
		`${main}.FAKE_SUFFIX.tmp`, `${main}.refresh.lock`, `${main}.transaction.lock`, `${flagged}.FAKE_SUFFIX.tmp`,
	])("refuses a pending artifact even when no canonical pool exists: %s", async (name) => {
		await mkdir(projectDir, { recursive: true });
		await writeFile(join(projectDir, name), "FAKE_SECRET");
		await expect(scan()).rejects.toThrow(/pending refresh or storage write/);
	});

	it("refuses a visible keychain migration marker even when keychain is off", async () => {
		await mkdir(legacyDir);
		await writeFile(join(legacyDir, `${legacyFlagged}.migrated-to-keychain.FAKE_SUFFIX`), "FAKE_SECRET");
		await expect(scan({ CODEX_KEYCHAIN: "0" })).rejects.toMatchObject({ code: "KEYCHAIN_MARKER" });
	});

	it.each([
		["FAKE_SECRET", "not valid JSON"],
		[JSON.stringify({ version: 4, accounts: [] }), "unsupported account file format"],
		[JSON.stringify({ version: 2, accounts: [] }), "unsupported account file format"],
		[JSON.stringify({ version: 3, accounts: {} }), "unsupported account file format"],
		[JSON.stringify({ version: 3, accounts: [fakeRow(1), { refreshToken: " " }] }), "invalid row"],
	])("fails closed for invalid pool data (case %#)", async (contents, reason) => {
		await mkdir(projectDir, { recursive: true });
		await writeFile(join(globalDir, main), JSON.stringify({ version: 3, accounts: [fakeRow(1)] }));
		await writeFile(join(projectDir, main), contents);
		const error = await scan().catch((error: unknown) => error);
		expect(error).toBeInstanceOf(CleanupPoolScanError);
		expect(String(error)).toContain(reason);
		expect(String(error)).not.toMatch(/FAKE_|cleanup-pools-/);
	});

	it.each([flagged, legacyFlagged, blocked])("refuses unrecognized quarantined formats for %s", async (file) => {
		await mkdir(projectDir, { recursive: true });
		await writeFile(join(projectDir, file), JSON.stringify({ version: 3, accounts: [fakeRow(1)] }));
		await expect(scan()).rejects.toMatchObject({ code: "UNSUPPORTED_FORMAT" });
	});

	it("refuses invalid UTF-8 rather than matching against replacement characters", async () => {
		await mkdir(globalDir);
		await writeFile(join(globalDir, main), Buffer.concat([
			Buffer.from('{"version":3,"accounts":[{"refreshToken":"'), Buffer.from([0xff]), Buffer.from('"}]}'),
		]));
		await expect(scan()).rejects.toMatchObject({ code: "INVALID_JSON" });
	});

	it.each([
		["accountId", 123], ["accountUserId", null], ["organizationId", false],
		["accountIdSource", {}], ["accessToken", []], ["email", 123],
	])("fails closed for non-string optional identity field %s", async (field, value) => {
		await mkdir(legacyDir);
		await writeFile(join(legacyDir, blocked), JSON.stringify({ version: 1, accounts: [{ ...fakeRow(1), [field]: value }] }));
		await expect(scan()).rejects.toMatchObject({ code: "INVALID_IDENTITY" });
	});

	it("will not render unrecognized error codes or locations supplied to the exported class", () => {
		const error = new CleanupPoolScanError("FAKE_CODE", "FAKE_LOCATION");
		expect(error.code).toBe("UNKNOWN");
		expect(error.message).not.toContain("FAKE_");
		expect(error.cause).toBeUndefined();
	});

	it("does not classify invalid directory and pool entries as missing", async () => {
		await mkdir(join(globalDir, main), { recursive: true });
		await expect(scan()).rejects.toThrow(/could not be read as a regular file/);
		await rm(join(globalDir, main), { recursive: true });
		await writeFile(join(globalDir, "projects"), "FAKE_SECRET");
		await expect(scan()).rejects.toThrow(/expected a directory/);
	});

	it.skipIf(process.platform === "win32")("does not follow linked project directories or pool files", async () => {
		await mkdir(projectDir, { recursive: true });
		await symlink(join(root, "missing"), join(projectDir, main));
		await expect(scan()).rejects.toThrow(/could not be read as a regular file/);
		await rm(projectDir, { recursive: true });
		await symlink(cwd, projectDir);
		await expect(scan()).rejects.toThrow(/expected a directory/);
	});
});
