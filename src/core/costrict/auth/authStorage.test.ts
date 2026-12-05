import { beforeEach, describe, expect, it, vi } from "vitest"

const MOCK_IAT = 1_000_000_000
const MOCK_EXP = 2_000_000_000

vi.mock("jwt-decode", () => ({
	jwtDecode: vi.fn(() => ({
		exp: MOCK_EXP,
		iat: MOCK_IAT,
	})),
}))

vi.mock("./ipc/client", () => ({
	sendCostrictTokens: vi.fn(),
}))

import { CostrictAuthStorage } from "./authStorage"
import { sendCostrictTokens } from "./ipc/client"
import type { CostrictAuthTokens } from "./types"
import type { DeviceLoginCredentials } from "./loginServiceApi"

type MockProviderState = {
	currentApiConfigName: string
	apiConfiguration: {
		apiProvider: string
		costrictAccessToken: string
		costrictRefreshToken: string
		costrictState: string
	}
}

describe("CostrictAuthStorage", () => {
	let mockProvider: any

	const expectedUpdatedAt = new Date(MOCK_IAT * 1000).toLocaleString()
	const expectedExpiredAt = new Date(MOCK_EXP * 1000).toLocaleString()

	const newTokens: CostrictAuthTokens = {
		access_token: "new-access-token",
		refresh_token: "new-refresh-token",
		state: "new-state",
	}

	const buildState = (): MockProviderState => ({
		currentApiConfigName: "costrict-profile",
		apiConfiguration: {
			apiProvider: "costrict",
			costrictAccessToken: "old-access-token",
			costrictRefreshToken: "old-refresh-token",
			costrictState: "old-state",
		},
	})

	beforeEach(() => {
		vi.clearAllMocks()
		;(CostrictAuthStorage as any).instance = undefined

		mockProvider = {
			getState: vi.fn().mockResolvedValue(buildState()),
			providerSettingsManager: {
				saveMergeConfig: vi.fn().mockResolvedValue(undefined),
			},
			setValue: vi.fn().mockResolvedValue(undefined),
			upsertProviderProfile: vi.fn().mockResolvedValue(undefined),
			log: vi.fn(),
		}

		CostrictAuthStorage.setProvider(mockProvider)
	})

	it("persists legacy-oidc tokens to SecretStorage, merges other costrict profiles, upserts current profile, and broadcasts via IPC", async () => {
		await CostrictAuthStorage.getInstance().saveTokens(newTokens)

		const expectedConfig = {
			apiProvider: "costrict",
			costrictAuthProtocol: "legacy-oidc",
			costrictRefreshToken: newTokens.refresh_token,
			costrictAccessToken: newTokens.access_token,
			costrictState: newTokens.state,
			costrictDeviceSessionId: undefined,
			costrictSubjectId: undefined,
			costrictRefreshGeneration: undefined,
			costrictCookieExpiresAt: undefined,
			costrictRefreshExpiresAt: undefined,
			costrictApiKeyUpdatedAt: expectedUpdatedAt,
			costrictApiKeyExpiredAt: expectedExpiredAt,
		}

		expect(mockProvider.providerSettingsManager.saveMergeConfig).toHaveBeenCalledTimes(1)
		const [mergedConfig, filterFn] = mockProvider.providerSettingsManager.saveMergeConfig.mock.calls[0]
		expect(mergedConfig).toStrictEqual(expectedConfig)
		expect(filterFn("other-costrict-profile", { apiProvider: "costrict" })).toBe(true)
		expect(filterFn("costrict-profile", { apiProvider: "costrict" })).toBe(false)
		expect(filterFn("other-provider-profile", { apiProvider: "anthropic" })).toBe(false)

		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictRefreshToken", newTokens.refresh_token)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictAccessToken", newTokens.access_token)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictState", newTokens.state)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictAuthProtocol", "legacy-oidc")
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictDeviceSessionId", undefined)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictSubjectId", undefined)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictCookieExpiresAt", undefined)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictRefreshExpiresAt", undefined)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictApiKeyUpdatedAt", expectedUpdatedAt)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictApiKeyExpiredAt", expectedExpiredAt)

		expect(mockProvider.upsertProviderProfile).toHaveBeenCalledTimes(1)
		const [profileName, upsertedConfig, activate] = mockProvider.upsertProviderProfile.mock.calls[0]
		expect(profileName).toBe("costrict-profile")
		expect(upsertedConfig).toStrictEqual(expectedConfig)
		expect(activate).toBe(false)

		expect(sendCostrictTokens).toHaveBeenCalledTimes(1)
		expect(sendCostrictTokens).toHaveBeenCalledWith(newTokens)
	})

	it("still saves when only the access_token changed (refresh_token unchanged)", async () => {
		// refresh_token is identical to the stored value. The dedup guard must
		// only no-op when BOTH tokens match, otherwise a rotated access_token
		// would be silently dropped.
		const rotatedAccess: CostrictAuthTokens = {
			access_token: "new-access-token",
			refresh_token: "old-refresh-token",
			state: "new-state",
		}

		await CostrictAuthStorage.getInstance().saveTokens(rotatedAccess)

		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictAccessToken", rotatedAccess.access_token)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictRefreshToken", rotatedAccess.refresh_token)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictState", rotatedAccess.state)
		expect(mockProvider.providerSettingsManager.saveMergeConfig).toHaveBeenCalledTimes(1)
		expect(mockProvider.providerSettingsManager.saveMergeConfig.mock.calls[0][0]).toMatchObject({
			costrictAccessToken: rotatedAccess.access_token,
			costrictRefreshToken: rotatedAccess.refresh_token,
			costrictState: rotatedAccess.state,
		})
		expect(mockProvider.upsertProviderProfile).toHaveBeenCalledWith(
			"costrict-profile",
			expect.objectContaining({
				costrictAccessToken: rotatedAccess.access_token,
				costrictRefreshToken: rotatedAccess.refresh_token,
				costrictState: rotatedAccess.state,
			}),
			false,
		)
		expect(sendCostrictTokens).toHaveBeenCalledTimes(1)
		expect(sendCostrictTokens).toHaveBeenCalledWith(rotatedAccess)
	})

	it("is a no-op when both access and refresh tokens match the stored values", async () => {
		const sameTokens: CostrictAuthTokens = {
			access_token: "old-access-token",
			refresh_token: "old-refresh-token",
			state: "old-state",
		}

		await CostrictAuthStorage.getInstance().saveTokens(sameTokens)

		expect(mockProvider.setValue).not.toHaveBeenCalled()
		expect(mockProvider.providerSettingsManager.saveMergeConfig).not.toHaveBeenCalled()
		expect(mockProvider.upsertProviderProfile).not.toHaveBeenCalled()
		expect(sendCostrictTokens).not.toHaveBeenCalled()
	})

	it("isolates login-service secrets from exportable profile config in saveTokens", async () => {
		const loginServiceTokens: CostrictAuthTokens = {
			access_token: "ls-access-cookie",
			refresh_token: "ls-refresh-token",
			state: "ls-state",
			protocol: "login-service",
			subject_id: "sub-123",
			device_session_id: "sess-123",
			cookie_expires_at: "2027-01-01T00:00:00Z",
			refresh_expires_at: "2027-02-01T00:00:00Z",
			refresh_generation: 2,
		}

		await CostrictAuthStorage.getInstance().saveTokens(loginServiceTokens)

		const expectedProfileConfig = {
			apiProvider: "costrict",
			costrictAuthProtocol: undefined,
			costrictRefreshToken: undefined,
			costrictAccessToken: undefined,
			costrictState: undefined,
			costrictDeviceSessionId: undefined,
			costrictSubjectId: undefined,
			costrictRefreshGeneration: 2,
			costrictCookieExpiresAt: undefined,
			costrictRefreshExpiresAt: undefined,
			costrictApiKeyUpdatedAt: expectedUpdatedAt,
			costrictApiKeyExpiredAt: expectedExpiredAt,
		}

		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictRefreshToken", loginServiceTokens.refresh_token)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictAccessToken", loginServiceTokens.access_token)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictState", loginServiceTokens.state)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictAuthProtocol", "login-service")
		expect(mockProvider.setValue).toHaveBeenCalledWith(
			"costrictDeviceSessionId",
			loginServiceTokens.device_session_id,
		)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictSubjectId", loginServiceTokens.subject_id)
		expect(mockProvider.setValue).toHaveBeenCalledWith(
			"costrictCookieExpiresAt",
			loginServiceTokens.cookie_expires_at,
		)
		expect(mockProvider.setValue).toHaveBeenCalledWith(
			"costrictRefreshExpiresAt",
			loginServiceTokens.refresh_expires_at,
		)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictApiKeyUpdatedAt", expectedUpdatedAt)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictApiKeyExpiredAt", expectedExpiredAt)

		expect(mockProvider.providerSettingsManager.saveMergeConfig).toHaveBeenCalledTimes(1)
		expect(mockProvider.providerSettingsManager.saveMergeConfig.mock.calls[0][0]).toStrictEqual(
			expectedProfileConfig,
		)

		expect(mockProvider.upsertProviderProfile).toHaveBeenCalledTimes(1)
		const [profileName, upsertedConfig, activate] = mockProvider.upsertProviderProfile.mock.calls[0]
		expect(profileName).toBe("costrict-profile")
		expect(upsertedConfig).toStrictEqual(expectedProfileConfig)
		expect(activate).toBe(false)

		expect(sendCostrictTokens).toHaveBeenCalledTimes(1)
		expect(sendCostrictTokens).toHaveBeenCalledWith(loginServiceTokens)
	})

	it("persists login-service credentials via saveDeviceCredentials while keeping profile secrets undefined", async () => {
		const credentials: DeviceLoginCredentials = {
			transaction_id: "tx-456",
			status: "DELIVERED",
			subject_id: "sub-456",
			device_session_id: "sess-456",
			cs_user_cookie: "cookie-token-456",
			cookie_expires_at: "2027-03-01T00:00:00Z",
			refresh_token: "refresh-token-456",
			refresh_expires_at: "2027-04-01T00:00:00Z",
			refresh_generation: 5,
		}

		await CostrictAuthStorage.getInstance().saveDeviceCredentials(credentials)

		const expectedProfileConfig = {
			apiProvider: "costrict",
			costrictAuthProtocol: undefined,
			costrictRefreshToken: undefined,
			costrictAccessToken: undefined,
			costrictState: undefined,
			costrictDeviceSessionId: undefined,
			costrictSubjectId: undefined,
			costrictRefreshGeneration: credentials.refresh_generation,
			costrictCookieExpiresAt: undefined,
			costrictRefreshExpiresAt: undefined,
			costrictApiKeyUpdatedAt: expectedUpdatedAt,
			costrictApiKeyExpiredAt: expectedExpiredAt,
		}

		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictAccessToken", credentials.cs_user_cookie)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictRefreshToken", credentials.refresh_token)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictState", credentials.device_session_id)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictAuthProtocol", "login-service")
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictDeviceSessionId", credentials.device_session_id)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictSubjectId", credentials.subject_id)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictCookieExpiresAt", credentials.cookie_expires_at)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictRefreshExpiresAt", credentials.refresh_expires_at)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictApiKeyUpdatedAt", expectedUpdatedAt)
		expect(mockProvider.setValue).toHaveBeenCalledWith("costrictApiKeyExpiredAt", expectedExpiredAt)

		expect(mockProvider.providerSettingsManager.saveMergeConfig).toHaveBeenCalledTimes(1)
		expect(mockProvider.providerSettingsManager.saveMergeConfig.mock.calls[0][0]).toStrictEqual(
			expectedProfileConfig,
		)

		expect(mockProvider.upsertProviderProfile).toHaveBeenCalledTimes(1)
		const [profileName, upsertedConfig, activate] = mockProvider.upsertProviderProfile.mock.calls[0]
		expect(profileName).toBe("costrict-profile")
		expect(upsertedConfig).toStrictEqual(expectedProfileConfig)
		expect(activate).toBe(false)

		expect(sendCostrictTokens).toHaveBeenCalledTimes(1)
		expect(sendCostrictTokens).toHaveBeenCalledWith({
			access_token: credentials.cs_user_cookie,
			refresh_token: credentials.refresh_token,
			state: credentials.device_session_id,
			protocol: "login-service",
			subject_id: credentials.subject_id,
			device_session_id: credentials.device_session_id,
			cookie_expires_at: credentials.cookie_expires_at,
			refresh_expires_at: credentials.refresh_expires_at,
			refresh_generation: credentials.refresh_generation,
		})
	})
})
