import { jwtDecode } from "jwt-decode"
import type { CostrictAuthTokens, CostrictLoginState } from "./types"
import type { DeviceLoginCredentials } from "./loginServiceApi"
import type { ClineProvider } from "../../webview/ClineProvider"
import { sendCostrictTokens } from "./ipc/client"
import { getClientId } from "../../../utils/getClientId"

export class CostrictAuthStorage {
	private static clineProvider?: ClineProvider
	private static instance?: CostrictAuthStorage

	public static setProvider(clineProvider: ClineProvider): void {
		CostrictAuthStorage.clineProvider = clineProvider
	}
	public static getInstance(): CostrictAuthStorage {
		if (!CostrictAuthStorage.instance) {
			CostrictAuthStorage.instance = new CostrictAuthStorage()
		}
		return CostrictAuthStorage.instance
	}

	/**
	 * Save authentication tokens
	 */
	async saveTokens(tokens: CostrictAuthTokens): Promise<void> {
		if (!CostrictAuthStorage.clineProvider) return
		const state = await CostrictAuthStorage.clineProvider.getState()
		if (!state.currentApiConfigName) {
			return
		}
		if (
			tokens.access_token === state.apiConfiguration.costrictAccessToken &&
			tokens.refresh_token === state.apiConfiguration.costrictRefreshToken
		) {
			CostrictAuthStorage.clineProvider?.log(
				`[CostrictLoginManager:${state}] saveTokens: tokens are already saved`,
			)
			return
		}
		const { exp, iat } = jwtDecode(tokens.access_token) as any
		const costrictApiKeyUpdatedAt = new Date(iat * 1000).toLocaleString()
		const costrictApiKeyExpiredAt = new Date(exp * 1000).toLocaleString()
		const isLoginService = tokens.protocol === "login-service"
		const config = {
			...state.apiConfiguration,
			// LoginService secrets are kept in SecretStorage. Do not duplicate
			// them into provider profile JSON, which is exportable configuration.
			costrictAuthProtocol: isLoginService ? undefined : (tokens.protocol ?? "legacy-oidc"),
			costrictRefreshToken: isLoginService ? undefined : tokens.refresh_token,
			costrictAccessToken: isLoginService ? undefined : tokens.access_token,
			costrictState: isLoginService ? undefined : tokens.state,
			costrictDeviceSessionId: isLoginService ? undefined : tokens.device_session_id,
			costrictSubjectId: isLoginService ? undefined : tokens.subject_id,
			costrictRefreshGeneration: tokens.refresh_generation,
			costrictCookieExpiresAt: isLoginService ? undefined : tokens.cookie_expires_at,
			costrictRefreshExpiresAt: isLoginService ? undefined : tokens.refresh_expires_at,
			costrictApiKeyUpdatedAt,
			costrictApiKeyExpiredAt,
		}
		await CostrictAuthStorage.clineProvider?.providerSettingsManager.saveMergeConfig(
			config,
			(name, { apiProvider }) => {
				return apiProvider === "costrict" && name !== state.currentApiConfigName
			},
		)
		await Promise.all([
			CostrictAuthStorage.clineProvider.setValue("costrictRefreshToken", tokens.refresh_token),
			CostrictAuthStorage.clineProvider.setValue("costrictAccessToken", tokens.access_token),
			CostrictAuthStorage.clineProvider.setValue("costrictState", tokens.state),
			CostrictAuthStorage.clineProvider.setValue("costrictAuthProtocol", tokens.protocol ?? "legacy-oidc"),
			CostrictAuthStorage.clineProvider.setValue("costrictDeviceSessionId", tokens.device_session_id),
			CostrictAuthStorage.clineProvider.setValue("costrictSubjectId", tokens.subject_id),
			CostrictAuthStorage.clineProvider.setValue("costrictCookieExpiresAt", tokens.cookie_expires_at),
			CostrictAuthStorage.clineProvider.setValue("costrictRefreshExpiresAt", tokens.refresh_expires_at),
			CostrictAuthStorage.clineProvider.setValue("costrictApiKeyUpdatedAt", costrictApiKeyUpdatedAt),
			CostrictAuthStorage.clineProvider.setValue("costrictApiKeyExpiredAt", costrictApiKeyExpiredAt),
		])
		await CostrictAuthStorage.clineProvider.upsertProviderProfile(state.currentApiConfigName, config, false)

		sendCostrictTokens(tokens)
	}

	/** Save a LoginService credential set in the secret-backed provider state. */
	async saveDeviceCredentials(credentials: DeviceLoginCredentials, baseUrl?: string): Promise<void> {
		await this.saveTokens({
			access_token: credentials.cs_user_cookie,
			refresh_token: credentials.refresh_token,
			state: credentials.device_session_id,
			protocol: "login-service",
			subject_id: credentials.subject_id,
			device_session_id: credentials.device_session_id,
			cookie_expires_at: credentials.cookie_expires_at,
			refresh_expires_at: credentials.refresh_expires_at,
			refresh_generation: credentials.refresh_generation,
			...(baseUrl ? { base_url: baseUrl } : {}),
		})
	}

	/**
	 * Get saved authentication tokens
	 */
	async getTokens(): Promise<CostrictAuthTokens | null> {
		if (!CostrictAuthStorage.clineProvider) return null
		const state = await CostrictAuthStorage.clineProvider.getState()
		return {
			access_token: state.apiConfiguration.costrictAccessToken,
			refresh_token: state.apiConfiguration.costrictRefreshToken,
			state: state.apiConfiguration.costrictState,
			protocol:
				state.apiConfiguration.costrictAuthProtocol === "login-service" ||
				state.apiConfiguration.costrictAuthProtocol === "legacy-oidc"
					? state.apiConfiguration.costrictAuthProtocol
					: undefined,
			device_session_id: state.apiConfiguration.costrictDeviceSessionId,
			subject_id: state.apiConfiguration.costrictSubjectId,
			refresh_generation: state.apiConfiguration.costrictRefreshGeneration,
			cookie_expires_at: state.apiConfiguration.costrictCookieExpiresAt,
			refresh_expires_at: state.apiConfiguration.costrictRefreshExpiresAt,
		} as CostrictAuthTokens
	}

	/**
	 * Save login status
	 */
	async saveLoginState(loginState: CostrictLoginState): Promise<void> {
		if (!CostrictAuthStorage.clineProvider) return
		const state = await CostrictAuthStorage.clineProvider.getState()
		if (!state.currentApiConfigName) {
			return
		}
		const config = { ...state.apiConfiguration, costrictState: loginState.state }
		// Save state value
		CostrictAuthStorage.clineProvider.setValue("costrictState", loginState.state)

		await CostrictAuthStorage.clineProvider.upsertProviderProfile(state.currentApiConfigName, config, false)
	}

	/**
	 * Get saved login status
	 */
	async getLoginState(): Promise<CostrictLoginState | null> {
		if (!CostrictAuthStorage.clineProvider) return null
		const state = await CostrictAuthStorage.clineProvider.getState()
		return state.apiConfiguration.costrictState
			? { state: state.apiConfiguration.costrictState, machineId: getClientId() }
			: null
	}

	/**
	 * Clear all authentication information
	 */
	async clearAllLoginState(): Promise<void> {
		if (!CostrictAuthStorage.clineProvider) return
		const state = await CostrictAuthStorage.clineProvider.getState()
		if (!state.currentApiConfigName) {
			return
		}
		const config = {
			costrictBaseUrl: "",
			costrictRefreshToken: "",
			costrictAccessToken: "",
			costrictState: "",
			costrictAuthProtocol: undefined,
			costrictDeviceSessionId: undefined,
			costrictSubjectId: undefined,
			costrictRefreshGeneration: undefined,
			costrictCookieExpiresAt: undefined,
			costrictRefreshExpiresAt: undefined,
			costrictApiKeyUpdatedAt: "",
			costrictApiKeyExpiredAt: "",
		}
		await CostrictAuthStorage.clineProvider?.providerSettingsManager.saveMergeConfig(
			config,
			(name) => name !== state.currentApiConfigName,
		)

		await CostrictAuthStorage.clineProvider.setValue("costrictBaseUrl", undefined)
		await CostrictAuthStorage.clineProvider.setValue("costrictAccessToken", undefined)
		await CostrictAuthStorage.clineProvider.setValue("costrictRefreshToken", undefined)
		await CostrictAuthStorage.clineProvider.setValue("costrictState", undefined)
		await CostrictAuthStorage.clineProvider.setValue("costrictAuthProtocol", undefined)
		await CostrictAuthStorage.clineProvider.setValue("costrictDeviceSessionId", undefined)
		await CostrictAuthStorage.clineProvider.setValue("costrictSubjectId", undefined)
		await CostrictAuthStorage.clineProvider.setValue("costrictCookieExpiresAt", undefined)
		await CostrictAuthStorage.clineProvider.setValue("costrictRefreshExpiresAt", undefined)
		await CostrictAuthStorage.clineProvider.setValue("costrictApiKeyUpdatedAt", undefined)
		await CostrictAuthStorage.clineProvider.setValue("costrictApiKeyExpiredAt", undefined)
		await CostrictAuthStorage.clineProvider.upsertProviderProfile(state.currentApiConfigName, config, false)
	}

	/**
	 * Check if there is valid login information
	 */
	async hasValidLogin(): Promise<boolean> {
		const tokens = await this.getTokens()
		return !!(tokens && tokens.access_token && tokens.refresh_token)
	}
}
