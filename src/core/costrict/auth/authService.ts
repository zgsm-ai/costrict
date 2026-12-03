import * as vscode from "vscode"
import { jwtDecode } from "jwt-decode"
import { CostrictAuthStorage } from "./authStorage"
import { CostrictAuthApi } from "./authApi"
import { CostrictAuthConfig } from "./authConfig"
import type { ProviderSettings, CostrictUserInfo } from "@roo-code/types"
import type { ClineProvider } from "../../webview/ClineProvider"
import { getParams, retryWrapper } from "../../../utils/costrictUtils"
import { joinUrl } from "../../../utils/joinUrl"
import { CostrictAuthStatus, CostrictAuthTokens, CostrictLoginState, LoginTokenResponse } from "./types"
import { generateNewSessionClientId, getClientId } from "../../../utils/getClientId"
import { sendCostrictLogout } from "./ipc/client"
import { readCostrictAccessToken } from "../runtime-config"
import type { CostrictTokenPair } from "../runtime-config/pickFresher"
import { LoginServiceApi, LoginServiceNetworkError, type DeviceLoginCredentials } from "./loginServiceApi"
import type { DeviceLoginTransaction } from "./types"
import { t } from "../../../i18n"
import { Package } from "../../../shared/package"
import { writeCostrictRuntimeAuth } from "../runtime-config"

function getRuntimeBaseUrl(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	try {
		const url = new URL(value.trim())
		if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
			return undefined
		return value.trim().replace(/\/+$/, "")
	} catch {
		return undefined
	}
}

let _loginState = ""

class LoginServiceNotFoundError extends Error {
	constructor() {
		super("LoginService transaction endpoint is unavailable")
		this.name = "LoginServiceNotFoundError"
	}
}

export type CostrictStartupAuthSource = "secret" | "file"

export interface CostrictStartupAuthTokens {
	tokens: CostrictAuthTokens
	source: CostrictStartupAuthSource
	baseUrl?: string
}

export class CostrictAuthService {
	private static instance: CostrictAuthService
	private static hasStatusBarLoginTip = false
	private static clineProvider: ClineProvider

	private loginStateTmp: CostrictLoginState | undefined
	private waitLoginPollingInterval?: NodeJS.Timeout
	private tokenRefreshInterval?: NodeJS.Timeout
	private startLoginTokenPollInterval?: NodeJS.Timeout
	private disposed = false
	private userInfo = {} as CostrictUserInfo
	private deviceLoginTransaction?: DeviceLoginTransaction
	private deviceRefreshPromise?: Promise<CostrictAuthTokens>

	public static setProvider(clineProvider: ClineProvider): void {
		CostrictAuthService.clineProvider = clineProvider
	}

	public static getInstance(): CostrictAuthService {
		if (!CostrictAuthService.instance) {
			if (!CostrictAuthService.clineProvider) {
				throw new Error("CostrictAuthService not initialized")
			}

			CostrictAuthService.instance = new CostrictAuthService()
		}
		return CostrictAuthService.instance
	}

	/**
	 * Resets the singleton instance for testing purposes.
	 * @internal
	 */
	public static _resetForTesting(): void {
		CostrictAuthService.instance = undefined!
	}

	/**
	 * Get API configuration
	 */
	private async getApiConfiguration(): Promise<ProviderSettings> {
		if (CostrictAuthService.clineProvider) {
			try {
				const state = await CostrictAuthService.clineProvider.getState()
				return state.apiConfiguration
			} catch (error) {
				console.error("Failed to get API configuration:", error)
			}
		}

		// Return default configuration
		return {
			apiProvider: "costrict",
			apiKey: "",
			costrictBaseUrl: CostrictAuthConfig.getInstance().getDefaultLoginBaseUrl(),
		}
	}

	/**
	 * Start login process
	 */
	async startLogin(): Promise<CostrictLoginState> {
		try {
			return await this.startLoginServiceLogin()
		} catch (error) {
			// Only a 404 from transaction creation activates legacy compatibility.
			if (error instanceof LoginServiceNotFoundError) return this.startLegacyLogin()
			if (
				error instanceof LoginServiceNetworkError ||
				(error instanceof TypeError && /fetch failed|failed to fetch|network error/i.test(error.message))
			) {
				const server = error instanceof LoginServiceNetworkError ? error.server : "LoginService"
				throw new Error(t("common:window.error.login_service_unavailable", { server }))
			}
			throw error
		}
	}

	private async startLoginServiceLogin(): Promise<CostrictLoginState> {
		this.stopWaitLoginPolling()
		this.stopRefreshToken()
		this.stopStartLoginTokenPoll()
		const result = await LoginServiceApi.getInstance().createDeviceLoginTransaction({
			name: vscode.env.appName || "CoStrict",
			platform: process.platform,
			client_version: Package.version,
		})
		if (result.httpStatus === 404) throw new LoginServiceNotFoundError()
		if (!result.success || !result.data) {
			throw new Error(`LoginService transaction creation failed: ${result.errorCode || result.httpStatus}`)
		}

		this.deviceLoginTransaction = result.data
		await vscode.env.openExternal(vscode.Uri.parse(result.data.login_url))
		const credentials = await this.pollDeviceLogin(result.data)
		await CostrictAuthStorage.getInstance().saveDeviceCredentials(credentials)
		this.deviceLoginTransaction = undefined
		const tokens: CostrictAuthTokens = {
			access_token: credentials.cs_user_cookie,
			refresh_token: credentials.refresh_token,
			state: credentials.device_session_id,
			protocol: "login-service",
			subject_id: credentials.subject_id,
			device_session_id: credentials.device_session_id,
			cookie_expires_at: credentials.cookie_expires_at,
			refresh_expires_at: credentials.refresh_expires_at,
			refresh_generation: credentials.refresh_generation,
		}
		await this.writeRuntimeAuthAfterLogin(tokens)
		this.startDeviceTokenRefresh(tokens)
		this.onLoginSuccess(tokens)
		return { state: credentials.device_session_id, machineId: this.getMachineId() }
	}

	private async pollDeviceLogin(transaction: DeviceLoginTransaction): Promise<DeviceLoginCredentials> {
		const deadline = Date.parse(transaction.expires_at)
		let intervalSeconds = transaction.poll_interval_seconds
		while (Date.now() < deadline) {
			let result: Awaited<ReturnType<LoginServiceApi["claimDeviceLoginTransaction"]>>
			try {
				result = await LoginServiceApi.getInstance().claimDeviceLoginTransaction(transaction)
			} catch (error) {
				// A transient network failure does not invalidate the transaction.
				console.error("LoginService result polling failed:", error)
				await this.wait(Math.max(1, intervalSeconds) * 1000)
				continue
			}
			if (result.httpStatus === 200 && result.success && result.data && "cs_user_cookie" in result.data) {
				return result.data as DeviceLoginCredentials
			}
			if (result.httpStatus === 202) {
				const responseInterval =
					result.data && "poll_interval_seconds" in result.data
						? Number((result.data as { poll_interval_seconds?: number }).poll_interval_seconds)
						: undefined
				intervalSeconds =
					result.retryAfter ??
					(typeof responseInterval === "number" && Number.isFinite(responseInterval)
						? responseInterval
						: intervalSeconds)
				await this.wait(Math.max(1, intervalSeconds) * 1000)
				continue
			}
			if (result.httpStatus === 429 && result.retryAfter) {
				await this.wait(result.retryAfter * 1000)
				continue
			}
			if (result.httpStatus === 503) {
				await this.wait((result.retryAfter ?? intervalSeconds) * 1000)
				continue
			}
			throw new Error(`LoginService transaction failed: ${result.errorCode || result.httpStatus}`)
		}
		throw new Error("LoginService transaction expired")
	}

	private wait(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms))
	}

	private async startLegacyLogin(): Promise<CostrictLoginState> {
		this.stopWaitLoginPolling()
		this.stopRefreshToken()
		this.stopStartLoginTokenPoll()
		// Generate new login state parameters
		this.loginStateTmp = this.generateLoginState()
		_loginState = this.loginStateTmp!.state
		// Build login URL
		const loginUrl = await this.buildLoginUrl(this.loginStateTmp)
		// Copy login URL to clipboard so users can paste it manually if needed
		void vscode.env.clipboard.writeText(loginUrl).then(() => {
			vscode.window.showInformationMessage(t("common:login_url_copied"))
		})
		// Open login page in default browser
		await vscode.env.openExternal(vscode.Uri.parse(loginUrl))

		// Show notification
		const result = await this.getStartLoginTokenPoll(this.loginStateTmp!.state)
		this.startWaitLoginPolling(Object.assign(this.loginStateTmp, result.data))

		return this.loginStateTmp
	}

	getStartLoginTokenPoll(state: string): Promise<LoginTokenResponse> {
		return new Promise((resolve, reject) => {
			const maxAttempt = 60
			let attempt = 0
			// Clear previous timer
			this.stopStartLoginTokenPoll()

			if (this.disposed) {
				reject(new Error("AuthService has been disposed"))
				return
			}

			const run = async () => {
				if (_loginState !== state) {
					throw new Error(`Login state changed: ${_loginState} <-- ${state}`)
				}

				attempt++
				if (attempt > maxAttempt) {
					this.stopStartLoginTokenPoll()
					reject(new Error("Timeout getting login token"))
					return
				}

				CostrictAuthApi.getInstance()
					.getRefreshUserToken("", this.getMachineId(), state)
					.then((result) => {
						if (result.data?.access_token && result.data?.refresh_token && result.data?.state === state) {
							this.stopStartLoginTokenPoll()
							resolve(result)
						} else {
							this.startLoginTokenPollInterval = setTimeout(run, 3000)
						}
					})
					.catch((error) => {
						console.error(`Attempt ${attempt} failed to get login token:`, error)
					})
			}

			run()
		})
	}

	/**
	 * Start polling login status
	 */
	private async startWaitLoginPolling(loginState: CostrictLoginState & CostrictAuthTokens): Promise<void> {
		const maxAttempt = 60
		let attempt = 0
		const pollLoginState = async () => {
			if (_loginState !== loginState.state) {
				throw new Error(`Login state changed: ${_loginState} <-- ${loginState.state}`)
			}

			try {
				const { data, success } = await retryWrapper(
					"pollLoginState",
					() => CostrictAuthApi.getInstance().getUserLoginState(loginState.state, loginState.access_token),
					undefined,
					0,
				)

				if (
					success &&
					data?.state &&
					data.state === this.loginStateTmp?.state &&
					data?.status === CostrictAuthStatus.LOGGED_IN
				) {
					// Login successful, save tokens
					await CostrictAuthStorage.getInstance().saveTokens(loginState)
					await this.writeRuntimeAuthAfterLogin(loginState)
					// After successful login, save login status locally
					await CostrictAuthStorage.getInstance().saveLoginState(loginState)
					// Stop polling
					this.stopWaitLoginPolling()

					// Start token refresh timer
					this.startTokenRefresh(
						loginState.refresh_token,
						loginState.machineId || getClientId(),
						loginState.state,
					)

					// Trigger login success event
					this.onLoginSuccess(loginState)
					return
				}
			} catch (error) {
				console.error("Failed to poll login status:", error)
			}

			if (++attempt > maxAttempt) {
				vscode.window.showInformationMessage("Login timeout!")
				return
			}

			// Set polling interval (check every 5 seconds)
			this.waitLoginPollingInterval = setTimeout(
				pollLoginState,
				CostrictAuthConfig.getInstance().getWaitLoginPollingInterval(),
			)
		}

		// Execute immediately once
		await pollLoginState()
	}

	private async writeRuntimeAuthAfterLogin(tokens: CostrictAuthTokens): Promise<void> {
		try {
			await writeCostrictRuntimeAuth(tokens)
		} catch (error) {
			CostrictAuthService.clineProvider?.log(
				`Failed to write auth.json after successful login: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	/**
	 * Stop polling
	 */
	private stopStartLoginTokenPoll(): void {
		if (this.startLoginTokenPollInterval) {
			clearInterval(this.startLoginTokenPollInterval)
			this.startLoginTokenPollInterval = undefined
		}
	}
	private stopWaitLoginPolling(): void {
		if (this.waitLoginPollingInterval) {
			clearTimeout(this.waitLoginPollingInterval)
			this.waitLoginPollingInterval = undefined
		}
	}

	private stopRefreshToken(): void {
		if (this.tokenRefreshInterval) {
			clearInterval(this.tokenRefreshInterval)
			this.tokenRefreshInterval = undefined
		}
	}

	/**
	 * Start token refresh timer
	 */
	startTokenRefresh(refreshToken: string, machineId: string, state: string): void {
		// Clear previous timer
		this.stopRefreshToken()
		if (this.disposed) return
		// Periodically refresh token
		this.tokenRefreshInterval = setInterval(
			async (refreshToken, machineId, state) => {
				try {
					await this.refreshToken(refreshToken, machineId, state)
				} catch (error) {
					console.error("Failed to auto-refresh token:", error)
					vscode.window.showErrorMessage("Token refresh failed, please login again")
				}
			},
			CostrictAuthConfig.getInstance().getTokenRefreshInterval(refreshToken),
			refreshToken,
			machineId,
			state,
		)
	}

	/**
	 * Refresh token
	 */
	async refreshToken(
		refreshToken: string,
		machineId: string,
		state: string,
		auto = true,
	): Promise<CostrictAuthTokens> {
		const stored = await CostrictAuthStorage.getInstance().getTokens()
		if (stored?.protocol === "login-service") return this.refreshDeviceToken(stored)
		try {
			const { success, data, message } = await retryWrapper("refreshToken", () =>
				CostrictAuthApi.getInstance().getRefreshUserToken(refreshToken, machineId, state),
			)

			if (
				success &&
				data &&
				data.access_token &&
				data.refresh_token &&
				this.loginStateTmp?.state === data.state
			) {
				// Update saved tokens
				await CostrictAuthStorage.getInstance().saveTokens(data)

				// Update refresh timer
				if (auto) {
					this.startTokenRefresh(data.refresh_token, machineId, state)
				}

				return data
			} else {
				throw new Error(`[${state}]` + (message || "Failed to refresh token"))
			}
		} catch (error) {
			console.error(`[${state}] Failed to refresh token`, error)
			throw error
		}
	}

	private startDeviceTokenRefresh(tokens: CostrictAuthTokens): void {
		this.stopRefreshToken()
		const expiresAt = tokens.cookie_expires_at ? Date.parse(tokens.cookie_expires_at) : 0
		const delay = Math.max(3000, expiresAt - Date.now() - 60_000)
		this.tokenRefreshInterval = setTimeout(() => {
			void this.refreshDeviceToken(tokens).catch((error) => {
				console.error("Failed to auto-refresh LoginService token:", error)
				void vscode.window.showErrorMessage("Token refresh failed, please login again")
			})
		}, delay) as unknown as NodeJS.Timeout
	}

	/** Start refresh scheduling for a credential set restored during activation. */
	startAutomaticRefresh(tokens: CostrictAuthTokens): void {
		if (tokens.protocol === "login-service") this.startDeviceTokenRefresh(tokens)
		else this.startTokenRefresh(tokens.refresh_token, getClientId(), tokens.state)
	}

	private async refreshDeviceToken(current: CostrictAuthTokens): Promise<CostrictAuthTokens> {
		if (this.deviceRefreshPromise) return this.deviceRefreshPromise
		this.deviceRefreshPromise = (async () => {
			const refreshDeadline = current.cookie_expires_at
				? Date.parse(current.cookie_expires_at)
				: Date.now() + 60_000
			let result = await LoginServiceApi.getInstance().refreshToken(current.refresh_token)
			while (!result.success || !result.data) {
				const retryable =
					result.httpStatus === 503 ||
					result.httpStatus === 429 ||
					(result.httpStatus === 409 && result.errorCode === "refresh_in_progress")
				if (!retryable || Date.now() >= refreshDeadline) {
					throw new Error(`LoginService refresh failed: ${result.errorCode || result.httpStatus}`)
				}
				await this.wait((result.retryAfter ?? 5) * 1000)
				result = await LoginServiceApi.getInstance().refreshToken(current.refresh_token)
			}
			const next = result.data
			if (
				!next.device_session_id ||
				(current.device_session_id !== undefined && next.device_session_id !== current.device_session_id) ||
				next.subject_id !== current.subject_id ||
				next.refresh_generation < (current.refresh_generation ?? 0)
			) {
				throw new Error("LoginService refresh response belongs to an older session or generation")
			}
			const credentials: DeviceLoginCredentials = {
				...next,
				transaction_id: "",
				status: "DELIVERED",
			}
			await CostrictAuthStorage.getInstance().saveDeviceCredentials(credentials)
			const updated: CostrictAuthTokens = {
				...current,
				device_session_id: next.device_session_id,
				state: next.device_session_id,
				access_token: next.cs_user_cookie,
				refresh_token: next.refresh_token,
				cookie_expires_at: next.cookie_expires_at,
				refresh_expires_at: next.refresh_expires_at,
				refresh_generation: next.refresh_generation,
			}
			this.startDeviceTokenRefresh(updated)
			return updated
		})().finally(() => {
			this.deviceRefreshPromise = undefined
		})
		return this.deviceRefreshPromise
	}

	async getTokens() {
		return await CostrictAuthStorage.getInstance().getTokens()
	}
	async saveTokens(tokens: CostrictAuthTokens) {
		return await CostrictAuthStorage.getInstance().saveTokens(tokens)
	}

	/** The shared file takes precedence, even if the extension has newer tokens. */
	async getStartupAuthTokens(): Promise<CostrictStartupAuthTokens | null> {
		let file: (Partial<CostrictAuthTokens> & { base_url?: unknown }) | null = null
		try {
			file = readCostrictAccessToken()
		} catch {
			// Missing, unreadable or incomplete files leave the local session usable.
		}
		const local = await this.getStoredTokensForStartup()
		if (
			typeof file?.access_token === "string" &&
			file.access_token &&
			typeof file.refresh_token === "string" &&
			file.refresh_token
		) {
			const { access_token, refresh_token } = file
			const baseUrl = getRuntimeBaseUrl(file.base_url)
			// Older shared files omit the protocol. A legacy RT is a compact JWT;
			// the device RT is opaque and must never be decoded.
			const device =
				file.protocol === "login-service" ||
				(!file.protocol &&
					((local?.refresh_token === refresh_token && local.protocol === "login-service") ||
						refresh_token.split(".").length !== 3))
			if (device) {
				const same =
					local?.protocol === "login-service" && local.refresh_token === refresh_token ? local : undefined
				try {
					const { sub, exp } = jwtDecode(access_token)
					const subject_id = file.subject_id || same?.subject_id || sub
					const device_session_id = file.device_session_id || same?.device_session_id
					const cookie_expires_at =
						file.cookie_expires_at || (exp && new Date(exp * 1000).toISOString()) || same?.cookie_expires_at
					if (subject_id && cookie_expires_at) {
						return {
							source: "file",
							baseUrl,
							tokens: {
								protocol: "login-service",
								access_token,
								refresh_token,
								subject_id,
								device_session_id,
								state: device_session_id || "",
								cookie_expires_at,
								refresh_expires_at: file.refresh_expires_at ?? same?.refresh_expires_at,
								refresh_generation: file.refresh_generation ?? same?.refresh_generation,
							},
						}
					}
				} catch {
					// An invalid business JWT cannot restore a device session.
				}
			} else {
				const state = file.state || (local?.protocol !== "login-service" && local?.state)
				if (state && this.isRefreshTokenValid(refresh_token))
					return { source: "file", baseUrl, tokens: { access_token, refresh_token, state } }
			}
		}
		if (local?.protocol === "login-service") {
			return local.access_token && local.refresh_token && local.subject_id && local.device_session_id
				? { source: "secret", tokens: local }
				: null
		}
		const pair = this.toValidTokenPair(local)
		return pair && local?.state ? { source: "secret", tokens: { ...pair, state: local.state } } : null
	}

	/**
	 * Check login status on plugin startup.
	 */
	async checkLoginStatusOnStartup(): Promise<boolean> {
		return (await this.getStartupAuthTokens()) !== null
	}

	private async getStoredTokensForStartup(): Promise<CostrictAuthTokens | null> {
		try {
			return await CostrictAuthStorage.getInstance().getTokens()
		} catch (error) {
			console.error("Failed to check login status on startup:", error)
			return null
		}
	}

	private toValidTokenPair(
		tokens?: { access_token?: string; refresh_token?: string } | null,
	): CostrictTokenPair | null {
		if (!tokens?.access_token || !tokens.refresh_token || !this.isRefreshTokenValid(tokens.refresh_token)) {
			return null
		}

		return {
			access_token: tokens.access_token,
			refresh_token: tokens.refresh_token,
		}
	}

	private isRefreshTokenValid(refreshToken: string): boolean {
		try {
			const jwt = jwtDecode(refreshToken) as any
			return jwt.exp * 1000 > Date.now()
		} catch {
			return false
		}
	}

	/**
	 * Get current token
	 */
	async getCurrentAccessToken(): Promise<string | null> {
		const tokens = await CostrictAuthStorage.getInstance().getTokens()
		return tokens?.access_token || null
	}

	/**
	 * Logout
	 */
	async logout(auto = false): Promise<void> {
		// Stop all timers
		this.stopStartLoginTokenPoll()
		this.stopWaitLoginPolling()
		this.stopRefreshToken()
		if (this.deviceLoginTransaction) {
			try {
				await LoginServiceApi.getInstance().cancelDeviceLoginTransaction(this.deviceLoginTransaction)
			} finally {
				this.deviceLoginTransaction = undefined
			}
		}

		if (!auto) {
			// Trigger logout event
			await this.onLogout()
		}
		// Clear stored login information
		await CostrictAuthStorage.getInstance().clearAllLoginState()
		if (!auto) {
			sendCostrictLogout(generateNewSessionClientId())
		}
	}

	/**
	 * Generate login state parameters
	 */
	private generateLoginState(): CostrictLoginState {
		return {
			state: this.generateRandomString(),
			machineId: this.getMachineId(),
		}
	}

	/**
	 * Build login URL
	 */
	private async buildLoginUrl(loginState: CostrictLoginState): Promise<string> {
		const apiConfig = await this.getApiConfiguration()
		const baseUrl = this.getLoginBaseUrl(apiConfig)
		const params = getParams(loginState.state, [])

		return `${joinUrl(baseUrl, [CostrictAuthApi.getInstance().loginUrl])}?${params.map((p) => p.join("=")).join("&")}`
	}

	/**
	 * Get login base URL
	 */
	private getLoginBaseUrl(apiConfig: ProviderSettings): string {
		// Prefer using baseUrl from apiConfiguration
		const baseUrl = apiConfig.costrictBaseUrl?.trim()
		if (baseUrl) {
			return baseUrl
		}

		// Use default URL
		return CostrictAuthConfig.getInstance().getDefaultLoginBaseUrl()
	}

	/**
	 * Generate random string
	 */
	private generateRandomString(): string {
		return Math.random().toString(36).substring(2) + Date.now().toString(36)
	}

	/**
	 * Get machine ID
	 */
	private getMachineId(): string {
		// Use VSCode's machine ID or generate a unique identifier
		return getClientId()
	}

	/**
	 * Login success callback
	 */
	protected onLoginSuccess(tokens: CostrictAuthTokens): void {
		this.updateUserInfo(tokens.access_token)
		vscode.window.showInformationMessage(`${this.userInfo.name} user logged in successfully`)
		CostrictAuthService.clineProvider?.postMessageToWebview?.({ type: "costrictLogined" })
	}

	updateUserInfo(token: string) {
		const jwt = jwtDecode(token) as any

		this.userInfo = {
			id: jwt.universal_id,
			name: jwt?.properties?.oauth_GitHub_username || jwt.id,
			picture: jwt.avatar,
			email: jwt.email,
			phone: jwt.phone,
		}
	}

	getUserInfo() {
		return this.userInfo
	}

	/**
	 * Logout callback
	 */
	protected async onLogout() {
		const state = await CostrictAuthStorage.getInstance().getLoginState()
		const tokens = await CostrictAuthStorage.getInstance().getTokens()
		// Can add post-logout logic here
		await retryWrapper(
			"onLogout",
			() => CostrictAuthApi.getInstance().logoutUser(state?.state || tokens?.state, tokens?.access_token),
			undefined,
			1,
		)
	}

	static async openStatusBarLoginTip(
		opt: {
			cb?: () => void
			errorTitle?: string
			btnText?: string
		} = {},
	) {
		if (this.hasStatusBarLoginTip) return
		this.hasStatusBarLoginTip = true

		const reLoginText = opt?.btnText || "Login"

		vscode.window
			.showWarningMessage(opt?.errorTitle || t("common:window.error.login_for_full_features"), reLoginText)
			.then(async (selection) => {
				this.hasStatusBarLoginTip = false
				if (selection !== reLoginText) {
					opt?.cb?.()
					return
				}

				opt?.cb?.()
				CostrictAuthService?.instance?.startLogin()
			})
	}

	/**
	 * Dispose service
	 */
	dispose(): void {
		this.disposed = true
		this.stopStartLoginTokenPoll()
		this.stopWaitLoginPolling()
		this.stopRefreshToken()
	}
}
