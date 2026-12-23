import type { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";
import { refreshErrorCodes } from "./lib/refresh-error.js";

const quotaWindow = z.object({ remainingPercent: z.number().nullable(), resetAt: z.number().nullable() });
const refreshError = z.enum(refreshErrorCodes);
const accountSelection = z.object({ index: z.number().int().positive(), target: z.string().min(1) });
const nativeLogin = z.union([
	z.object({ status: z.literal("matched"), credentialID: z.string().min(1) }),
	z.object({ status: z.enum(["none", "ambiguous", "unavailable"]) }),
]);
export type DesktopNativeLogin = z.infer<typeof nativeLogin>;

export const CodexQuotaRpc = {
	id: "oc-codex-multi-auth-desktop",
	methods: {
		quota: {
			input: z.object({ refresh: z.boolean().optional(), automatic: z.boolean().optional(), subscriptions: z.boolean().optional(), account: accountSelection.optional() }),
			output: z.object({
				accounts: z.array(z.object({
					index: z.number().int(), active: z.boolean(), enabled: z.boolean(), accountTarget: z.string().nullable(),
					displayName: z.string().optional(),
					isDelinquent: z.boolean().nullable(), subscriptionEndAt: z.number().nullable(), gracePeriodEndAt: z.number().nullable(),
					planType: z.string().nullable(), planWeight: z.number().int().positive().optional(),
					resetCredits: z.number().int().nonnegative().nullable(), resetTarget: z.string().nullable(),
					fiveHour: quotaWindow, weekly: quotaWindow, updatedAt: z.number().nullable(),
					refreshErrors: z.object({ quota: refreshError.optional(), subscription: refreshError.optional() }).optional(),
				})),
				stale: z.boolean(),
				refreshTargetStale: z.literal(true).optional(),
			}),
		},
		updateAccount: {
			input: z.discriminatedUnion("action", [
				accountSelection.extend({ action: z.literal("remove"), confirm: z.literal(true) }),
				accountSelection.extend({ action: z.literal("disable") }),
				accountSelection.extend({ action: z.literal("enable") }),
			]),
			output: z.object({ outcome: z.enum(["updated", "stale", "failed"]), native: nativeLogin.optional() }),
		},
		redeemResetCredit: {
			input: z.object({ index: z.number().int().positive(), target: z.string().min(1), confirm: z.literal(true) }),
			output: z.object({ outcome: z.enum(["redeemed", "redeemedCleanupFailed", "unavailable", "failed", "uncertain"]) }),
		},
	},
	events: {},
} as const satisfies Rpc.Definition;
