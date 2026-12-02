import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../packages/core/lib/auth/auth.js", () => ({
	AUTHORIZE_URL: "https://auth.openai.com/oauth/authorize",
	CLIENT_ID: "test-client-id",
	exchangeAuthorizationCode: vi.fn(async () => ({
		type: "success" as const,
		access: "device-access",
		refresh: "device-refresh",
		expires: Date.now() + 60_000,
	})),
}));

vi.mock("../packages/core/lib/logger.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../packages/core/lib/logger.js")>();
	return {
		...actual,
		logError: vi.fn(),
	};
});

import {
	buildDeviceCodeInstructions,
	completeDeviceCodeSession,
	createDeviceCodeSession,
} from "../packages/core/lib/auth/device-code.js";
import { exchangeAuthorizationCode } from "../packages/core/lib/auth/auth.js";
import { logError } from "../packages/core/lib/logger.js";

describe("device-code auth", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("creates a device-code session from the auth server response", async () => {
		globalThis.fetch = vi.fn(async () =>
			new Response(
				JSON.stringify({
					device_auth_id: "device-auth-1",
					usercode: "ABCD-EFGH",
					interval: "7",
				}),
				{ status: 200 },
			),
		) as typeof fetch;

		const result = await createDeviceCodeSession();

		expect(result).toEqual({
			type: "ready",
			session: {
				verificationUrl: "https://auth.openai.com/codex/device",
				userCode: "ABCD-EFGH",
				deviceAuthId: "device-auth-1",
				intervalSeconds: 7,
			},
		});
		if (result.type === "ready") {
			expect(buildDeviceCodeInstructions(result.session)).toContain("ABCD-EFGH");
		}
	});

	it("reports when device-code login is unavailable", async () => {
		globalThis.fetch = vi.fn(async () => new Response("missing", { status: 404 })) as typeof fetch;

		const result = await createDeviceCodeSession();

		expect(result.type).toBe("failed");
		if (result.type === "failed") {
			expect(result.failure.reason).toBe("http_error");
			expect(result.failure.statusCode).toBe(404);
			expect(result.failure.message).toContain("not enabled");
		}
	});

	it("redacts auth-server bodies before logging usercode failures", async () => {
		const sensitiveBody = `device_auth_id=secret-${"x".repeat(160)}`;
		globalThis.fetch = vi.fn(async () => new Response(sensitiveBody, { status: 500 })) as typeof fetch;

		const result = await createDeviceCodeSession();

		expect(result.type).toBe("failed");
		expect(vi.mocked(logError)).toHaveBeenCalledTimes(1);
		const [message] = vi.mocked(logError).mock.calls[0] ?? [];
		expect(message).toContain("device-code usercode request failed: 500");
		expect(message).not.toContain(sensitiveBody);
		expect(message).toContain(sensitiveBody.slice(0, 120));
	});

	it("polls until an authorization code is issued and exchanges it", async () => {
		globalThis.fetch = vi
			.fn()
			.mockResolvedValueOnce(new Response("", { status: 403 }))
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						authorization_code: "auth-code-1",
						code_verifier: "code-verifier-1",
					}),
					{ status: 200 },
				),
			) as typeof fetch;

		const result = await completeDeviceCodeSession({
			verificationUrl: "https://auth.openai.com/codex/device",
			userCode: "ABCD-EFGH",
			deviceAuthId: "device-auth-1",
			intervalSeconds: 0,
		});

		expect(result.type).toBe("success");
		expect(vi.mocked(exchangeAuthorizationCode)).toHaveBeenCalledWith(
			"auth-code-1",
			"code-verifier-1",
			"https://auth.openai.com/deviceauth/callback",
		);
	});

	it("times out when no authorization code is issued", async () => {
		globalThis.fetch = vi.fn(async () => new Response("", { status: 403 })) as typeof fetch;

		const result = await completeDeviceCodeSession(
			{
				verificationUrl: "https://auth.openai.com/codex/device",
				userCode: "ABCD-EFGH",
				deviceAuthId: "device-auth-1",
				intervalSeconds: 0,
			},
			{ maxWaitMs: 0 },
		);

		expect(result).toEqual({
			type: "failed",
			reason: "unknown",
			message:
				"Device code authorization timed out after 15 minutes; restart login for a fresh code",
		});
	});

	it("redacts auth-server bodies before logging poll failures", async () => {
		const sensitiveBody = `authorization_context=secret-${"y".repeat(160)}`;
		globalThis.fetch = vi.fn(async () => new Response(sensitiveBody, { status: 500 })) as typeof fetch;

		const result = await completeDeviceCodeSession({
			verificationUrl: "https://auth.openai.com/codex/device",
			userCode: "ABCD-EFGH",
			deviceAuthId: "device-auth-1",
			intervalSeconds: 1,
		});

		expect(result.type).toBe("failed");
		expect(vi.mocked(logError)).toHaveBeenCalledTimes(1);
		const [message] = vi.mocked(logError).mock.calls[0] ?? [];
		expect(message).toContain("device-code token poll failed: 500");
		expect(message).not.toContain(sensitiveBody);
		expect(message).toContain(sensitiveBody.slice(0, 120));
	});

	it("masks emails in network error messages returned to the caller", async () => {
		globalThis.fetch = vi.fn(async () => {
			throw new Error("connect failed for victim@example.com");
		}) as typeof fetch;

		const result = await completeDeviceCodeSession({
			verificationUrl: "https://auth.openai.com/codex/device",
			userCode: "ABCD-EFGH",
			deviceAuthId: "device-auth-1",
			intervalSeconds: 1,
		});

		expect(result.type).toBe("failed");
		if (result.type === "failed") {
			expect(result.message).not.toContain("victim@example.com");
			expect(result.message).toContain("connect failed");
		}
	});

	it("bounds the upstream body in user-facing failure messages", async () => {
		const hugeBody = `error-${"z".repeat(2000)}`;
		globalThis.fetch = vi.fn(async () => new Response(hugeBody, { status: 500 })) as typeof fetch;

		const result = await completeDeviceCodeSession({
			verificationUrl: "https://auth.openai.com/codex/device",
			userCode: "ABCD-EFGH",
			deviceAuthId: "device-auth-1",
			intervalSeconds: 1,
		});

		expect(result.type).toBe("failed");
		if (result.type === "failed") {
			expect(result.message ?? "").not.toContain(hugeBody);
			expect((result.message ?? "").length).toBeLessThan(400);
		}
	});
});
