import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const fakeJwt = (exp: number, sub = "user-1") => {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
	const payload = Buffer.from(JSON.stringify({ iat: 1, exp, sub, id: sub })).toString("base64url")
	return `${header}.${payload}.sig`
}

const mocks = vi.hoisted(() => ({
	openExternal: vi.fn().mockResolvedValue(true),
	showInformationMessage: vi.fn(),
	showErrorMessage: vi.fn(),
	saveDeviceCredentials: vi.fn().mockResolvedValue(undefined),
	getTokens: vi.fn().mockResolvedValue(null),
	getLoginState: vi.fn().mockResolvedValue(null),
	clearAllLoginState: vi.fn().mockResolvedValue(undefined),
	writeCostrictRuntimeAuth: vi.fn().mockResolvedValue(undefined),
	readCostrictAccessToken: vi.fn().mockReturnValue(null),
	logoutUser: vi.fn().mockResolvedValue(undefined),
	sendCostrictLogout: vi.fn(),
}))

vi.mock("vscode", async (importOriginal) => {
	const actual = await importOriginal<typeof import("vscode")>()
	return {
		...actual,
		env: {
			...actual.env,
			appName: "VS Code",
			openExternal: mocks.openExternal,
		},
		Uri: {
			...actual.Uri,
			parse: (value: string) => value,
		},
		window: {
			...actual.window,
			showInformationMessage: mocks.showInformationMessage,
			showErrorMessage: mocks.showErrorMessage,
		},
	}
})

vi.mock("./authStorage", () => ({
	CostrictAuthStorage: {
		getInstance: () => ({
			saveDeviceCredentials: mocks.saveDeviceCredentials,
			getTokens: mocks.getTokens,
			getLoginState: mocks.getLoginState,
			clearAllLoginState: mocks.clearAllLoginState,
		}),
	},
}))

vi.mock("./authApi", () => ({
	CostrictAuthApi: {
		getInstance: () => ({
			logoutUser: mocks.logoutUser,
		}),
	},
}))

vi.mock("./authConfig", () => ({
	CostrictAuthConfig: {
		getInstance: () => ({
			getDefaultApiBaseUrl: () => "https://public.default.example",
			getDefaultLoginBaseUrl: () => "https://public.default.example",
		}),
	},
}))

vi.mock("./ipc/client", () => ({
	sendCostrictLogout: mocks.sendCostrictLogout,
}))

vi.mock("../runtime-config", () => ({
	readCostrictAccessToken: mocks.readCostrictAccessToken,
	writeCostrictRuntimeAuth: mocks.writeCostrictRuntimeAuth,
}))

vi.mock("../../../i18n", () => ({
	t: (key: string) => key,
}))

import { CostrictAuthService } from "./authService"
import { LoginServiceApi, parseRetryAfterSeconds } from "./loginServiceApi"

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			...headers,
		},
	})
}

describe("parseRetryAfterSeconds", () => {
	it("parses numeric seconds, zero, HTTP-Date, and rejects invalid headers", () => {
		const now = Date.parse("2026-12-05T10:00:00.000Z")
		expect(parseRetryAfterSeconds("7", now)).toBe(7)
		expect(parseRetryAfterSeconds("0", now)).toBe(0)
		expect(parseRetryAfterSeconds("Sat, 05 Dec 2026 10:00:12 GMT", now)).toBe(12)
		expect(parseRetryAfterSeconds("Sat, 05 Dec 2026 09:59:50 GMT", now)).toBe(0)
		expect(parseRetryAfterSeconds("not-a-date", now)).toBeUndefined()
		expect(parseRetryAfterSeconds(null, now)).toBeUndefined()
	})
})

describe("LoginServiceApi baseUrl binding", () => {
	const originalFetch = globalThis.fetch

	beforeEach(() => {
		vi.clearAllMocks()
		LoginServiceApi._resetForTesting()
	})

	afterEach(() => {
		globalThis.fetch = originalFetch
	})

	it("throws instead of silently falling back to public URL when provider state fails", async () => {
		LoginServiceApi.setProvider({
			getState: vi.fn().mockRejectedValue(new Error("provider state unavailable")),
		} as any)

		await expect(LoginServiceApi.getInstance().resolveBaseUrl()).rejects.toThrow("provider state unavailable")
	})

	it("sends cancel and refresh requests strictly to the provided bound baseUrl", async () => {
		const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true, data: {} }))
		globalThis.fetch = fetchMock as any

		// Even if provider points elsewhere, bound baseUrl must win.
		LoginServiceApi.setProvider({
			getState: vi.fn().mockResolvedValue({
				apiConfiguration: { costrictBaseUrl: "https://other.example" },
			}),
		} as any)

		await LoginServiceApi.getInstance().cancelDeviceLoginTransaction(
			{ transaction_id: "tx-1", claim_secret: "secret-1" },
			"https://private-a.example/gateway/",
		)
		expect(fetchMock).toHaveBeenLastCalledWith(
			"https://private-a.example/gateway/login-service/api/v1/device/login/transactions/tx-1",
			expect.objectContaining({ method: "DELETE" }),
		)

		await LoginServiceApi.getInstance().refreshToken("opaque-rt-1", "https://private-a.example/gateway/")
		expect(fetchMock).toHaveBeenLastCalledWith(
			"https://private-a.example/gateway/login-service/api/v1/token/refresh",
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({ Authorization: "Bearer opaque-rt-1" }),
			}),
		)
	})
})

describe("CostrictAuthService LoginService lifecycle fixes", () => {
	const originalFetch = globalThis.fetch
	let currentBaseUrl: string
	let mockProvider: any

	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-12-05T10:00:00.000Z"))
		vi.clearAllMocks()
		CostrictAuthService._resetForTesting()
		LoginServiceApi._resetForTesting()

		currentBaseUrl = "https://private-a.example"
		mockProvider = {
			getState: vi.fn().mockImplementation(async () => ({
				apiConfiguration: { costrictBaseUrl: currentBaseUrl },
			})),
			postMessageToWebview: vi.fn(),
			log: vi.fn(),
		}
		CostrictAuthService.setProvider(mockProvider)
		LoginServiceApi.setProvider(mockProvider)
	})

	afterEach(() => {
		CostrictAuthService.getInstance().dispose()
		vi.useRealTimers()
		globalThis.fetch = originalFetch
	})

	it("#3 & #9: repeat startLogin cancels the previous transaction on its original baseUrl even after switching servers", async () => {
		const exp = Math.floor(Date.now() / 1000) + 3600
		const credentials2 = {
			transaction_id: "tx-2",
			status: "DELIVERED",
			subject_id: "user-2",
			device_session_id: "sess-2",
			cs_user_cookie: fakeJwt(exp, "user-2"),
			cookie_expires_at: new Date(Date.now() + 3600_000).toISOString(),
			refresh_token: "ort.2.secret",
			refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
			refresh_generation: 1,
		}

		const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === "https://private-a.example/login-service/api/v1/device/login/transactions") {
				return jsonResponse(200, {
					success: true,
					data: {
						transaction_id: "tx-1",
						mode: "browser",
						status: "PENDING",
						login_url: "https://private-a.example/login/1",
						claim_secret: "secret-1",
						result_url: "https://private-a.example/result/1",
						expires_at: new Date(Date.now() + 60_000).toISOString(),
						poll_interval_seconds: 5,
					},
				})
			}
			if (url === "https://private-a.example/result/1") {
				return jsonResponse(202, { success: true, data: { status: "PENDING" } })
			}
			if (url === "https://private-a.example/login-service/api/v1/device/login/transactions/tx-1") {
				expect(init?.method).toBe("DELETE")
				return jsonResponse(200, { success: true, data: { transaction_id: "tx-1", status: "CANCELLED" } })
			}
			if (url === "https://private-b.example/login-service/api/v1/device/login/transactions") {
				return jsonResponse(200, {
					success: true,
					data: {
						transaction_id: "tx-2",
						mode: "browser",
						status: "PENDING",
						login_url: "https://private-b.example/login/2",
						claim_secret: "secret-2",
						result_url: "https://private-b.example/result/2",
						expires_at: new Date(Date.now() + 60_000).toISOString(),
						poll_interval_seconds: 5,
					},
				})
			}
			if (url === "https://private-b.example/result/2") {
				return jsonResponse(200, { success: true, data: credentials2 })
			}
			throw new Error(`Unexpected fetch URL: ${url}`)
		})
		globalThis.fetch = fetchMock as any

		const service = CostrictAuthService.getInstance()
		const firstLogin = service.startLogin()
		// Catch early so vitest does not report an unhandled rejection before we assert on it.
		const firstLoginResult = firstLogin.catch((err) => err)

		// Let tx-1 create and enter its first 202 poll wait.
		await vi.advanceTimersByTimeAsync(100)

		// Switch deployment to B and click login again.
		currentBaseUrl = "https://private-b.example"
		const secondLogin = await service.startLogin()
		const firstError = await firstLoginResult

		expect(firstError).toBeInstanceOf(Error)
		expect(secondLogin.state).toBe("sess-2")
		expect(fetchMock).toHaveBeenCalledWith(
			"https://private-a.example/login-service/api/v1/device/login/transactions/tx-1",
			expect.objectContaining({
				method: "DELETE",
				headers: expect.objectContaining({ Authorization: "Bearer secret-1" }),
			}),
		)
		expect(mocks.saveDeviceCredentials).toHaveBeenCalledTimes(1)
		expect(mocks.saveDeviceCredentials).toHaveBeenCalledWith(credentials2, "https://private-b.example")
	})

	it("#9: offline logout still clears local login state when cancelling remote transaction fails", async () => {
		const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
			if (url.endsWith("/transactions") && init?.method === "POST") {
				return jsonResponse(200, {
					success: true,
					data: {
						transaction_id: "tx-offline",
						mode: "browser",
						status: "PENDING",
						login_url: "https://private-a.example/login/offline",
						claim_secret: "secret-offline",
						result_url: "https://private-a.example/result/offline",
						expires_at: new Date(Date.now() + 60_000).toISOString(),
						poll_interval_seconds: 5,
					},
				})
			}
			if (url.endsWith("/result/offline")) {
				return jsonResponse(202, { success: true, data: { status: "PENDING" } })
			}
			if (url.endsWith("/transactions/tx-offline") && init?.method === "DELETE") {
				throw new TypeError("fetch failed")
			}
			throw new Error(`Unexpected fetch URL: ${url}`)
		})
		globalThis.fetch = fetchMock as any

		const service = CostrictAuthService.getInstance()
		const pendingLogin = service.startLogin().catch((err) => err)
		await vi.advanceTimersByTimeAsync(100)

		await service.logout()
		const loginErr = await pendingLogin

		expect(loginErr).toBeInstanceOf(Error)
		expect(mocks.clearAllLoginState).toHaveBeenCalledTimes(1)
	})

	it("#10: pollDeviceLogin backs off on 429 without Retry-After, 429/503 with Retry-After: 0, and respects HTTP-Date", async () => {
		const exp = Math.floor(Date.now() / 1000) + 3600
		const credentials = {
			transaction_id: "tx-backoff",
			status: "DELIVERED",
			subject_id: "user-1",
			device_session_id: "sess-1",
			cs_user_cookie: fakeJwt(exp, "user-1"),
			cookie_expires_at: new Date(Date.now() + 3600_000).toISOString(),
			refresh_token: "ort.1.secret",
			refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
			refresh_generation: 1,
		}

		const pollTimes: number[] = []
		let pollCount = 0
		const fetchMock = vi.fn().mockImplementation(async (url: string) => {
			if (url.endsWith("/transactions")) {
				return jsonResponse(200, {
					success: true,
					data: {
						transaction_id: "tx-backoff",
						mode: "browser",
						status: "PENDING",
						login_url: "https://private-a.example/login/backoff",
						claim_secret: "secret-backoff",
						result_url: "https://private-a.example/result/backoff",
						expires_at: new Date(Date.now() + 120_000).toISOString(),
						poll_interval_seconds: 2,
					},
				})
			}
			if (url.endsWith("/result/backoff")) {
				pollTimes.push(Date.now())
				pollCount++
				// 1st: 429 without Retry-After -> backoff attempt 1 = 2s
				if (pollCount === 1) return jsonResponse(429, { success: false, error: { code: "rate_limited" } })
				// 2nd: 503 with Retry-After: 0 -> must NOT spin at 0ms; backoff attempt 2 = 4s
				if (pollCount === 2) return jsonResponse(503, { success: false }, { "retry-after": "0" })
				// 3rd: 429 with HTTP-Date (+7s) -> must wait 7s
				if (pollCount === 3) {
					const retryAt = new Date(Date.now() + 7000).toUTCString()
					return jsonResponse(429, { success: false }, { "retry-after": retryAt })
				}
				return jsonResponse(200, { success: true, data: credentials })
			}
			throw new Error(`Unexpected fetch URL: ${url}`)
		})
		globalThis.fetch = fetchMock as any

		const loginPromise = CostrictAuthService.getInstance().startLogin()
		await vi.advanceTimersByTimeAsync(20_000)
		const result = await loginPromise

		expect(result.state).toBe("sess-1")
		expect(pollCount).toBe(4)
		expect(pollTimes[1] - pollTimes[0]).toBe(2000)
		expect(pollTimes[2] - pollTimes[1]).toBe(4000)
		expect(pollTimes[3] - pollTimes[2]).toBe(7000)
	})

	it("#8 & #3: auto-refresh recovers after transient network outage, uses refresh_expires_at, and stays bound to original baseUrl", async () => {
		const exp = Math.floor(Date.now() / 1000) + 3600
		const refreshed = {
			subject_id: "user-1",
			device_session_id: "sess-1",
			cs_user_cookie: fakeJwt(exp, "user-1"),
			cookie_expires_at: new Date(Date.now() + 3600_000).toISOString(),
			refresh_token: "ort.2.secret",
			refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
			refresh_generation: 2,
		}

		let refreshCalls = 0
		const fetchMock = vi.fn().mockImplementation(async (url: string) => {
			refreshCalls++
			// First 3 inline attempts fail with network error -> triggers scheduled 30s retry.
			if (refreshCalls <= 3) {
				throw new TypeError("fetch failed")
			}
			return jsonResponse(200, { success: true, data: refreshed })
		})
		globalThis.fetch = fetchMock as any

		// Even though cookie_expires_at is already in the past, refresh_expires_at is still valid.
		const tokens = {
			protocol: "login-service" as const,
			access_token: fakeJwt(Math.floor(Date.now() / 1000) - 60, "user-1"),
			refresh_token: "ort.1.secret",
			state: "sess-1",
			subject_id: "user-1",
			device_session_id: "sess-1",
			cookie_expires_at: new Date(Date.now() - 60_000).toISOString(),
			refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
			refresh_generation: 1,
			base_url: "https://private-a.example",
		}
		mocks.getTokens.mockResolvedValue(tokens)

		// Change active config to a different server to ensure refresh stays bound to private-a.
		currentBaseUrl = "https://other.example"

		CostrictAuthService.getInstance().startAutomaticRefresh(tokens)

		// Initial schedule (3s) + inline backoff retries (5s + 10s) -> fails transiently, reschedules in 30s.
		await vi.advanceTimersByTimeAsync(20_000)
		expect(refreshCalls).toBe(3)
		expect(mocks.showErrorMessage).not.toHaveBeenCalled()
		expect(mocks.saveDeviceCredentials).not.toHaveBeenCalled()

		// Advance 30s -> scheduled retry runs and succeeds now that network recovered.
		await vi.advanceTimersByTimeAsync(35_000)
		expect(refreshCalls).toBe(4)
		expect(mocks.saveDeviceCredentials).toHaveBeenCalledTimes(1)
		expect(mocks.saveDeviceCredentials).toHaveBeenCalledWith(
			expect.objectContaining({ refresh_token: "ort.2.secret", refresh_generation: 2 }),
			"https://private-a.example",
		)
		expect(fetchMock).toHaveBeenLastCalledWith(
			"https://private-a.example/login-service/api/v1/token/refresh",
			expect.any(Object),
		)
	})

	it("#8: terminal 401 refresh failure stops auto-refresh and alerts the user", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(jsonResponse(401, { success: false, error: { code: "invalid_grant" } }))
		globalThis.fetch = fetchMock as any

		const tokens = {
			protocol: "login-service" as const,
			access_token: fakeJwt(Math.floor(Date.now() / 1000) + 10, "user-1"),
			refresh_token: "ort.1.secret",
			state: "sess-1",
			subject_id: "user-1",
			device_session_id: "sess-1",
			cookie_expires_at: new Date(Date.now() + 10_000).toISOString(),
			refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
			refresh_generation: 1,
			base_url: "https://private-a.example",
		}

		CostrictAuthService.getInstance().startAutomaticRefresh(tokens)
		await vi.advanceTimersByTimeAsync(120_000)

		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(mocks.showErrorMessage).toHaveBeenCalledWith("Token refresh failed, please login again")
	})
})
