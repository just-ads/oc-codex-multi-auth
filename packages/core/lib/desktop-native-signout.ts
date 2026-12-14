import type { Plugin } from "@opencode/plugin";
import type { DesktopNativeLogin } from "../quota-rpc.js";
import { extractAccountId, extractAccountUserId } from "./auth/token-utils.js";
import { isNativeCodexMethod } from "./native-codex-identity.js";
import type { AccountMetadataV3 } from "./storage/migrations.js";

/** An older row can have seat claims only in its cached access token. */
export function mayShareDesktopLogin(selected: AccountMetadataV3, other: AccountMetadataV3): boolean {
	const workspace = selected.accountId ?? extractAccountId(selected.accessToken);
	const otherWorkspace = other.accountId ?? extractAccountId(other.accessToken);
	if (workspace && otherWorkspace && workspace !== otherWorkspace) return false;
	const seat = selected.accountUserId ?? extractAccountUserId(selected.accessToken);
	const otherSeat = other.accountUserId ?? extractAccountUserId(other.accessToken);
	if (seat && otherSeat && seat !== otherSeat) return false;
	return (!!workspace && workspace === otherWorkspace) || (!!seat && seat === otherSeat) || selected.refreshToken === other.refreshToken;
}

/** Resolve secrets on the service, not via the GUI's credential.list(). */
export async function findDesktopNativeLogin(integration: Plugin.Context["integration"], account: AccountMetadataV3, directory?: string): Promise<DesktopNativeLogin> {
	try {
		const { data } = await integration.get({ integrationID: "openai", location: { directory } });
		if (data.id !== "openai") return { status: "unavailable" };
		const poolWorkspace = extractAccountId(account.accessToken);
		const poolSeat = extractAccountUserId(account.accessToken);
		// These two persisted fields are also bound into the confirmation target.
		const selectedWorkspace = account.accountId;
		const selectedSeat = account.accountUserId;
		let matched: string | undefined;
		for (const connection of data.connections) {
			if (connection.type !== "credential" || connection.method !== "oauth") continue;
			const value = await integration.connection.resolve(connection);
			if (value?.type !== "oauth") return { status: "unavailable" };
			if (!isNativeCodexMethod(value.methodID)) continue;
			const workspace = extractAccountId(value.access);
			const seat = extractAccountUserId(value.access);
			if (workspace && selectedWorkspace && workspace !== selectedWorkspace) continue;
			if (seat && selectedSeat && seat !== selectedSeat) continue;
			// A grant can back multiple workspaces. Never match on a token alone,
			// or apply token-default claims to a manually selected organization.
			if (!workspace || workspace !== selectedWorkspace || !seat || seat !== selectedSeat ||
				(poolWorkspace && poolWorkspace !== selectedWorkspace) || (poolSeat && poolSeat !== selectedSeat) || account.organizationId || matched) {
				return { status: "ambiguous" };
			}
			if (!connection.id) return { status: "unavailable" };
			matched = connection.id;
		}
		return matched ? { status: "matched", credentialID: matched } : { status: "none" };
	} catch {
		// SDK errors may include credential data. Never serialize them to the GUI.
		return { status: "unavailable" };
	}
}
