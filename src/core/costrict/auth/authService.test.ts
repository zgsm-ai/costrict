import { beforeEach, describe, expect, it, vi } from "vitest"

// jwt-decode is NOT mocked: we feed it real (unsigned) JWTs so the
// refresh_token expiry logic in isRefreshTokenValid is exercised for real.
const fakeJwt = (exp: number, sub?: string) => {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
	const payload = Buffer.from(JSON.stringify({ iat: 1, exp, sub })).toString("base64url")
	return `${header}.${payload}.sig`
}

const mocks = vi.hoisted(() => ({
	getTokens: vi.fn(),
	readCostrictAccessToken: vi.fn(),
}))

vi.mock("./authStorage", () => ({
	CostrictAuthStorage: {
		getInstance: () => ({ getTokens: mocks.getTokens }),
	},
}))

vi.mock("../runtime-config", () => ({
	readCostrictAccessToken: mocks.readCostrictAccessToken,
}))

vi.mock("./authApi", () => ({
	CostrictAuthApi: { getInstance: () => ({}) },
}))

vi.mock("./authConfig", () => ({
	CostrictAuthConfig: { getInstance: () => ({}) },
}))

vi.mock("./ipc/client", () => ({
	sendCostrictLogout: vi.fn(),
}))

vi.mock("../../../i18n", () => ({
	t: (key: string) => key,
}))

import { CostrictAuthService } from "./authService"

const futureExp = Math.floor(Date.now() / 1000) + 3600
const pastExp = Math.floor(Date.now() / 1000) - 3600
const validRefresh = fakeJwt(futureExp)
const expiredRefresh = fakeJwt(pastExp)

describe("CostrictAuthService.checkLoginStatusOnStartup", () => {
	beforeEach(() => {
		mocks.getTokens.mockReset()
		mocks.readCostrictAccessToken.mockReset()
		CostrictAuthService._resetForTesting()
		CostrictAuthService.setProvider({} as any)
	})

	it("returns true when SecretStorage has both tokens and a valid refresh_token", async () => {
		mocks.getTokens.mockResolvedValue({
			access_token: "access",
			refresh_token: validRefresh,
			state: "s",
		})
		mocks.readCostrictAccessToken.mockReturnValue(null)

		expect(await CostrictAuthService.getInstance().checkLoginStatusOnStartup()).toBe(true)
	})

	it("recovers via auth.json when SecretStorage refresh_token is expired", async () => {
		mocks.getTokens.mockResolvedValue({
			access_token: "access",
			refresh_token: expiredRefresh,
			state: "s",
		})
		mocks.readCostrictAccessToken.mockReturnValue({
			access_token: "access",
			refresh_token: validRefresh,
		})

		expect(await CostrictAuthService.getInstance().checkLoginStatusOnStartup()).toBe(true)
	})

	it("returns auth.json tokens with the local state when auth.json wins", async () => {
		mocks.getTokens.mockResolvedValue({
			access_token: "old-access",
			refresh_token: expiredRefresh,
			state: "local-state",
		})
		mocks.readCostrictAccessToken.mockReturnValue({
			access_token: "file-access",
			refresh_token: validRefresh,
		})

		expect(await CostrictAuthService.getInstance().getStartupAuthTokens()).toEqual({
			source: "file",
			tokens: {
				access_token: "file-access",
				refresh_token: validRefresh,
				state: "local-state",
			},
		})
	})

	it("prefers the file even when SecretStorage holds a newer, complete device session", async () => {
		const local = {
			protocol: "login-service",
			subject_id: "local-user",
			device_session_id: "local-session",
			state: "local-session",
			access_token: fakeJwt(futureExp + 3600, "local-user"),
			refresh_token: "local-rt",
			refresh_generation: 8,
		}
		mocks.getTokens.mockResolvedValue(local)
		const file = {
			...local,
			subject_id: "file-user",
			device_session_id: "file-session",
			state: "file-session",
			access_token: fakeJwt(futureExp, "file-user"),
			refresh_token: "file-rt",
			refresh_generation: 0,
		}
		mocks.readCostrictAccessToken.mockReturnValue({ ...file, base_url: "https://internal.example.com/gateway/" })
		expect(await CostrictAuthService.getInstance().getStartupAuthTokens()).toMatchObject({
			source: "file",
			baseUrl: "https://internal.example.com/gateway",
			tokens: file,
		})
	})

	it("restores an older device file with an opaque RT without SecretStorage metadata", async () => {
		const pair = { access_token: fakeJwt(futureExp, "file-user"), refresh_token: "ort.version.example.secret" }
		mocks.readCostrictAccessToken.mockReturnValue(pair)
		mocks.getTokens.mockResolvedValue(null)
		expect(await CostrictAuthService.getInstance().getStartupAuthTokens()).toMatchObject({
			source: "file",
			tokens: {
				...pair,
				protocol: "login-service",
				subject_id: "file-user",
				cookie_expires_at: new Date(futureExp * 1000).toISOString(),
			},
		})
	})

	it("returns false when SecretStorage has refresh but NO access_token (stuck-state guard)", async () => {
		// Only a refresh_token is not enough: activate.ts cannot build a usable
		// pair from it, so reporting logged-in would leave the user stuck without
		// a re-auth path. Both tokens from the same source are required.
		mocks.getTokens.mockResolvedValue({
			access_token: "",
			refresh_token: validRefresh,
			state: "s",
		})
		mocks.readCostrictAccessToken.mockReturnValue(null)

		expect(await CostrictAuthService.getInstance().checkLoginStatusOnStartup()).toBe(false)
	})

	it("returns false when auth.json has refresh but NO access_token and SecretStorage is unusable", async () => {
		mocks.getTokens.mockResolvedValue(null)
		mocks.readCostrictAccessToken.mockReturnValue({
			access_token: "",
			refresh_token: validRefresh,
		})

		expect(await CostrictAuthService.getInstance().checkLoginStatusOnStartup()).toBe(false)
	})

	it("returns false when auth.json is valid but no local state is available", async () => {
		mocks.getTokens.mockResolvedValue(null)
		mocks.readCostrictAccessToken.mockReturnValue({
			access_token: "access",
			refresh_token: validRefresh,
		})

		expect(await CostrictAuthService.getInstance().checkLoginStatusOnStartup()).toBe(false)
	})

	it("returns false when neither source has a usable token pair", async () => {
		mocks.getTokens.mockResolvedValue(null)
		mocks.readCostrictAccessToken.mockReturnValue(null)

		expect(await CostrictAuthService.getInstance().checkLoginStatusOnStartup()).toBe(false)
	})

	it("returns false when both refresh_tokens are expired", async () => {
		mocks.getTokens.mockResolvedValue({
			access_token: "access",
			refresh_token: expiredRefresh,
			state: "s",
		})
		mocks.readCostrictAccessToken.mockReturnValue({
			access_token: "access",
			refresh_token: expiredRefresh,
		})

		expect(await CostrictAuthService.getInstance().checkLoginStatusOnStartup()).toBe(false)
	})
})
