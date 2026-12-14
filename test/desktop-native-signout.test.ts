import type { Plugin } from "@opencode/plugin";
import { describe, expect, it, vi } from "vitest";
import { findDesktopNativeLogin, mayShareDesktopLogin } from "../packages/core/lib/desktop-native-signout.js";
import type { AccountMetadataV3 } from "../packages/core/lib/storage/migrations.js";

type Integration = Plugin.Context["integration"];
type Resolve = Integration["connection"]["resolve"];
type Connection = Extract<Parameters<Resolve>[0], { type: "credential" }>;

const workspace = "FAKE_WORKSPACE";
const seat = "FAKE_SEAT";

function token(accountId: string, accountUserId?: string, signature = "native") {
	const payload = Buffer.from(JSON.stringify({
		"https://api.openai.com/auth": {
			chatgpt_account_id: accountId,
			chatgpt_account_user_id: accountUserId,
		},
	})).toString("base64url");
	return `header.${payload}.${signature}`;
}

const poolAccount: AccountMetadataV3 = {
	accountId: workspace,
	accountUserId: seat,
	accessToken: token(workspace, seat, "pool"),
	refreshToken: "FAKE_POOL_REFRESH",
	addedAt: 0,
	lastUsed: 0,
};

function connection(id: string, method: Connection["method"] = "oauth"): Connection {
	return { type: "credential", id, label: id, method };
}

function oauth(access = token(workspace, seat)) {
	return { type: "oauth" as const, methodID: "chatgpt-browser", access, refresh: "FAKE_NATIVE_REFRESH", expires: 2_000_000_000_000 };
}

function integrationFixture(...connections: Connection[]) {
	const get = vi.fn(async (_input: { integrationID: string }) => ({ data: { id: "openai", connections } }));
	const resolve = vi.fn<Resolve>();
	return { integration: { get, connection: { resolve } } as unknown as Integration, get, resolve };
}

describe("findDesktopNativeLogin", () => {
	it("selects the unique OAuth credential for the pool account's workspace and seat", async () => {
		const otherSeat = connection("FAKE_OTHER_CREDENTIAL");
		const sameSeat = connection("FAKE_MATCHING_CREDENTIAL");
		const { integration, get, resolve } = integrationFixture(otherSeat, sameSeat);
		resolve.mockImplementation(async (candidate) =>
			candidate.type === "credential" && candidate.id === sameSeat.id ? oauth() : oauth(token(workspace, "FAKE_OTHER_SEAT")),
		);

		await expect(findDesktopNativeLogin(integration, poolAccount)).resolves.toEqual({
			status: "matched", credentialID: sameSeat.id,
		});
		expect(get).toHaveBeenCalledWith(expect.objectContaining({ integrationID: "openai" }));
	});

	it("reports ambiguity when two OAuth credentials match the same workspace and seat", async () => {
		const { integration, resolve } = integrationFixture(connection("FAKE_FIRST"), connection("FAKE_SECOND"));
		resolve.mockResolvedValue(oauth());

		await expect(findDesktopNativeLogin(integration, poolAccount)).resolves.toEqual({ status: "ambiguous" });
	});

	it.each([
		["a different seat in the same workspace", token(workspace, "FAKE_OTHER_SEAT")],
		["the same seat in a different workspace", token("FAKE_OTHER_WORKSPACE", seat)],
	])("does not match %s", async (_description, access) => {
		const { integration, resolve } = integrationFixture(connection("FAKE_NON_MATCHING_CREDENTIAL"));
		resolve.mockResolvedValue(oauth(access));

		await expect(findDesktopNativeLogin(integration, poolAccount)).resolves.toEqual({ status: "none" });
	});

	it.each([
		["a workspace claim without a seat claim", token(workspace)],
		["a malformed JWT", "header.not-json.signature"],
	])("does not select an OAuth credential with %s", async (_description, access) => {
		const { integration, resolve } = integrationFixture(connection("FAKE_UNIDENTIFIED_CREDENTIAL"));
		resolve.mockResolvedValue(oauth(access));

		await expect(findDesktopNativeLogin(integration, poolAccount)).resolves.toEqual({ status: "ambiguous" });
	});

	it("excludes API-key connections from OAuth credential lookup", async () => {
		const { integration, resolve } = integrationFixture(connection("FAKE_KEY_CREDENTIAL", "key"));

		await expect(findDesktopNativeLogin(integration, poolAccount)).resolves.toEqual({ status: "none" });
		expect(resolve).not.toHaveBeenCalled();
	});

	it("reports unavailable when the host fails to resolve an OAuth credential", async () => {
		const { integration, resolve } = integrationFixture(connection("FAKE_UNAVAILABLE_CREDENTIAL"));
		resolve.mockRejectedValue(new Error("credential resolution failed"));

		await expect(findDesktopNativeLogin(integration, poolAccount)).resolves.toEqual({ status: "unavailable" });
	});

	it("does not identify an organization override or conflicting cached seat as the token-default seat", async () => {
		const { integration, resolve } = integrationFixture(connection("FAKE_CREDENTIAL"));
		resolve.mockResolvedValue(oauth());
		for (const override of [{ organizationId: "FAKE_ORG" }, { accessToken: token(workspace, "FAKE_OTHER_SEAT") }]) {
			await expect(findDesktopNativeLogin(integration, { ...poolAccount, ...override })).resolves.toEqual({ status: "ambiguous" });
		}
	});

	it("recognizes another pool row with the same seat claims but no stored IDs", () => {
		expect(mayShareDesktopLogin(poolAccount, { ...poolAccount, accountId: undefined, accountUserId: undefined,
			refreshToken: "FAKE_OTHER_REFRESH" })).toBe(true);
	});
});
