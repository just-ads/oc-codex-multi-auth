import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { lock } from "proper-lockfile";

const testHome = vi.hoisted(
	() => `/tmp/oc-codex-model-pool-config-${process.pid}`,
);

vi.mock("node:os", async () => {
	const actual = await vi.importActual<typeof import("node:os")>("node:os");
	return { ...actual, homedir: () => testHome };
});

import { updateModelAccountPool } from "../packages/core/lib/config.js";
import { ConfigLockContentionError } from "../packages/core/lib/errors.js";

const configDir = join(testHome, ".opencode");
const configPath = join(configDir, "openai-codex-auth-config.json");

async function readConfig(): Promise<Record<string, unknown>> {
	return JSON.parse(await fs.readFile(configPath, "utf-8")) as Record<
		string,
		unknown
	>;
}

describe("model account pool config mutation", () => {
	beforeEach(async () => {
		await fs.rm(testHome, { recursive: true, force: true });
		await fs.mkdir(configDir, { recursive: true });
	});

	afterAll(async () => {
		await fs.rm(testHome, { recursive: true, force: true });
	});

	it("sets a canonical model key and preserves unrelated configuration", async () => {
		await fs.writeFile(
			configPath,
			JSON.stringify({
				rotationStrategy: "sticky",
				customFutureField: { keep: true },
				modelAccountPools: {
					" GPT-5.6-SOL ": ["old-one"],
					"gpt-5.6-sol": ["old-two"],
					"gpt-5.6-terra": ["terra-one"],
				},
			}),
		);

		const result = await updateModelAccountPool(
			" GPT-5.6-SOL ",
			"set",
			["new-one", "new-one", "new-two"],
		);
		const saved = await readConfig();

		expect(result).toMatchObject({
			model: "gpt-5.6-sol",
			previousAccountIds: ["old-one", "old-two"],
			accountIds: ["new-one", "new-two"],
			changed: true,
		});
		expect(saved).toMatchObject({
			rotationStrategy: "sticky",
			customFutureField: { keep: true },
			modelAccountPools: {
				"gpt-5.6-sol": ["new-one", "new-two"],
				"gpt-5.6-terra": ["terra-one"],
			},
		});
	});

	it("adds, removes, and clears stable IDs while preserving order", async () => {
		await fs.writeFile(
			configPath,
			JSON.stringify({ modelAccountPools: { model: ["one", "two"] } }),
		);

		await updateModelAccountPool("model", "add", ["two", "three"]);
		expect((await readConfig()).modelAccountPools).toEqual({
			model: ["one", "two", "three"],
		});

		await updateModelAccountPool("model", "remove", ["two"]);
		expect((await readConfig()).modelAccountPools).toEqual({
			model: ["one", "three"],
		});

		const modeResult = await updateModelAccountPool("model", "set-mode", [], {
			poolMode: "strict",
		});
		expect(modeResult).toMatchObject({
			previousPoolMode: "preferred",
			poolMode: "strict",
		});
		expect((await readConfig()).modelAccountPoolModes).toEqual({
			model: "strict",
		});

		await updateModelAccountPool("model", "clear");
		const cleared = await readConfig();
		expect(cleared).not.toHaveProperty("modelAccountPools");
		expect(cleared).not.toHaveProperty("modelAccountPoolModes");
	});

	it("rejects mode changes for models without a configured pool", async () => {
		await expect(
			updateModelAccountPool("missing", "set-mode", [], { poolMode: "strict" }),
		).rejects.toThrow("No model account pool configured");
	});

	it("atomically canonicalizes legacy IDs before removing a Business seat", async () => {
		await fs.writeFile(
			configPath,
			JSON.stringify({
				modelAccountPools: { model: ["business-account", "unresolved"] },
			}),
		);

		await updateModelAccountPool("model", "remove", ["seat-invited"], {
			normalizeExistingAccountIds: (ids) =>
				ids.flatMap((id) =>
					id === "business-account"
						? ["seat-owner", "seat-invited"]
						: [id],
				),
		});

		expect((await readConfig()).modelAccountPools).toEqual({
			model: ["seat-owner", "unresolved"],
		});
	});

	it("serializes concurrent mutations so updates are not lost", async () => {
		await fs.writeFile(
			configPath,
			JSON.stringify({ modelAccountPools: { model: ["one"] } }),
		);

		await Promise.all([
			updateModelAccountPool("model", "add", ["two"]),
			updateModelAccountPool("model", "add", ["three"]),
		]);

		expect((await readConfig()).modelAccountPools).toEqual({
			model: ["one", "two", "three"],
		});
	});

	it("waits for a foreign lock before reading and preserves the latest config", async () => {
		await fs.writeFile(
			configPath,
			JSON.stringify({ modelAccountPools: { model: ["one"] } }),
		);
		const releaseForeignLock = await lock(configPath, { realpath: false });
		const pendingMutation = updateModelAccountPool("model", "add", ["two"]);

		await new Promise((resolve) => setTimeout(resolve, 75));
		await fs.writeFile(
			configPath,
			JSON.stringify({
				rotationStrategy: "sticky",
				modelAccountPools: { model: ["one", "external"] },
			}),
		);
		await releaseForeignLock();
		await pendingMutation;

		expect(await readConfig()).toMatchObject({
			rotationStrategy: "sticky",
			modelAccountPools: { model: ["one", "external", "two"] },
		});
	});

	it(
		"degrades to a contention error when a foreign lock outlasts the retry budget",
		async () => {
			// Deliberately unmocked. Every other contention test stubs
			// proper-lockfile, so nothing else verifies the assumption the whole
			// degrade path rests on: that an exhausted retry budget really does
			// surface as code "ELOCKED".
			await fs.writeFile(
				configPath,
				JSON.stringify({ modelAccountPools: { model: ["one"] } }),
			);
			const releaseForeignLock = await lock(configPath, { realpath: false });
			try {
				await expect(
					updateModelAccountPool("model", "add", ["two"]),
				).rejects.toBeInstanceOf(ConfigLockContentionError);
			} finally {
				await releaseForeignLock();
			}

			// The contended call must be a no-op, not a partial write.
			expect(await readConfig()).toMatchObject({
				modelAccountPools: { model: ["one"] },
			});
		},
		20_000,
	);

	it("previews a change without creating or modifying the config file", async () => {
		const releaseForeignLock = await lock(configPath, { realpath: false });
		let result: Awaited<ReturnType<typeof updateModelAccountPool>>;
		try {
			result = await updateModelAccountPool("model", "set", ["one"], {
				dryRun: true,
			});
		} finally {
			await releaseForeignLock();
		}

		expect(result).toMatchObject({
			accountIds: ["one"],
			changed: true,
			dryRun: true,
		});
		await expect(fs.stat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("does not rewrite a pool that is unchanged under the lock", async () => {
		const original = `${JSON.stringify({
			modelAccountPools: { model: ["one"] },
		})}\n\n`;
		await fs.writeFile(configPath, original);
		const result = await updateModelAccountPool("model", "set", ["one"]);

		expect(result.changed).toBe(false);
		expect(await fs.readFile(configPath, "utf-8")).toBe(original);
	});

	it("refuses to overwrite malformed JSON", async () => {
		await fs.writeFile(configPath, "{ malformed");

		await expect(
			updateModelAccountPool("model", "set", ["one"]),
		).rejects.toThrow();
		expect(await fs.readFile(configPath, "utf-8")).toBe("{ malformed");
		const release = await lock(configPath, { realpath: false });
		await release();
	});

	it("refuses to overwrite an invalid existing pool", async () => {
		const original = JSON.stringify({ modelAccountPools: { model: [1] } });
		await fs.writeFile(configPath, original);

		await expect(
			updateModelAccountPool("model", "set", ["one"]),
		).rejects.toThrow("Existing modelAccountPools configuration is invalid");
		expect(await fs.readFile(configPath, "utf-8")).toBe(original);
	});

	it("reports the account ids that were on disk, not the expanded ones", async () => {
		await updateModelAccountPool("gpt-5.6-sol", "set", ["legacy-workspace"]);

		const result = await updateModelAccountPool(
			"gpt-5.6-sol",
			"add",
			["seat-invited"],
			{ normalizeExistingAccountIds: () => ["seat-owner"] },
		);

		// The expansion exists only to compute the next set. Surfacing it would
		// make callers report a "previous" count the config file never contained.
		expect(result.previousAccountIds).toEqual(["legacy-workspace"]);
		expect(result.accountIds).toEqual(["seat-owner", "seat-invited"]);
	});
});
