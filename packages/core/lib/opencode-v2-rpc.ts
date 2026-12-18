import type { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

export const CodexStatusRpc = {
	id: "oc-codex-multi-auth",
	methods: {
		status: {
			input: z.object({ width: z.number().int().min(1).max(1000) }),
			output: z.object({
				text: z.string(), details: z.string(), showFor: z.enum(["always", "codex-models"]),
				accountStorage: z.enum(["project", "global"]),
				// Configured glyph mode, sent unresolved so a remote TUI answers
				// `auto` against ITS environment, not the service's.
				glyphMode: z.enum(["ascii", "unicode", "auto"]).optional(),
				accounts: z.array(z.object({
					index: z.number().int(), label: z.string(), active: z.boolean(), enabled: z.boolean(),
					activeStartAt: z.number().nullable().optional(),
					activeUntilAt: z.number().nullable().optional(),
					gracePeriodEndAt: z.number().nullable().optional(),
					willRenew: z.boolean().nullable().optional(),
					isDelinquent: z.boolean().nullable().optional(),
					billingPeriod: z.string().nullable().optional(),
					planType: z.string().nullable().optional(),
				})),
			}),
		},
	},
	events: {},
} as const satisfies Rpc.Definition;
