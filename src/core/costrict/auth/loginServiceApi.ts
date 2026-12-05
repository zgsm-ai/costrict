import { CostrictAuthConfig } from "./authConfig"
import type { ProviderSettings } from "@roo-code/types"
import type { ClineProvider } from "../../webview/ClineProvider"
import { joinUrl } from "../../../utils/joinUrl"
import type { DeviceLoginTransaction } from "./types"

export interface LoginServiceResult<T> {
	httpStatus: number
	success: boolean
	data?: T
	errorCode?: string
	retryAfter?: number
}

export interface DeviceLoginCredentials {
	transaction_id: string
	status: "DELIVERED"
	subject_id: string
	device_session_id: string
	cs_user_cookie: string
	cookie_expires_at: string
	refresh_token: string
	refresh_expires_at: string
	refresh_generation: number
}

export class LoginServiceNetworkError extends Error {
	public readonly server: string

	constructor(cause?: unknown, server = "LoginService") {
		super("Unable to connect to the LoginService server. Please check your network connection and try again.")
		this.name = "LoginServiceNetworkError"
		this.server = server
		if (cause !== undefined) this.cause = cause
	}
}

type LoginEnvelope<T> = {
	success?: boolean
	data?: T
	error?: { code?: string }
}

function normalizeBaseUrl(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, "")
}

export function parseRetryAfterSeconds(headerValue: string | null, nowMs = Date.now()): number | undefined {
	if (!headerValue) return undefined
	const trimmed = headerValue.trim()
	if (!trimmed) return undefined
	if (/^\d+$/.test(trimmed)) {
		const seconds = Number.parseInt(trimmed, 10)
		return Number.isFinite(seconds) ? seconds : undefined
	}
	const parsedDate = Date.parse(trimmed)
	if (!Number.isNaN(parsedDate)) {
		return Math.max(0, Math.ceil((parsedDate - nowMs) / 1000))
	}
	return undefined
}

export class LoginServiceApi {
	private static provider?: ClineProvider
	private static instance?: LoginServiceApi

	public static setProvider(provider: ClineProvider): void {
		LoginServiceApi.provider = provider
	}

	public static getInstance(): LoginServiceApi {
		return (LoginServiceApi.instance ??= new LoginServiceApi())
	}

	/**
	 * Resets the singleton and provider for testing purposes.
	 * @internal
	 */
	public static _resetForTesting(): void {
		LoginServiceApi.instance = undefined
		LoginServiceApi.provider = undefined
	}

	/**
	 * Resolve the active deployment base URL from provider state.
	 * Throws if provider state cannot be read so callers never silently fall back
	 * to the public default deployment when sending deployment-bound secrets.
	 */
	async resolveBaseUrl(): Promise<string> {
		let config: ProviderSettings | undefined
		if (LoginServiceApi.provider) {
			const state = await LoginServiceApi.provider.getState()
			config = state.apiConfiguration
		}
		const configured = config?.costrictBaseUrl?.trim()
		return normalizeBaseUrl(configured || CostrictAuthConfig.getInstance().getDefaultApiBaseUrl())
	}

	private async request<T>(url: string, init: RequestInit): Promise<LoginServiceResult<T>> {
		let response: Response
		try {
			response = await fetch(url, {
				...init,
				headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
			})
		} catch (error) {
			// A network failure has no HTTP status and must never trigger the
			// legacy 404 compatibility fallback.
			let server = url
			try {
				server = new URL(url).origin
			} catch {
				// Keep the request URL when it cannot be parsed.
			}
			throw new LoginServiceNetworkError(error, server)
		}
		let body: LoginEnvelope<T> = {}
		try {
			body = (await response.json()) as LoginEnvelope<T>
		} catch {
			// Gateways may return a non-JSON error body.
		}
		const retryAfter = parseRetryAfterSeconds(response.headers.get("retry-after"))
		return {
			httpStatus: response.status,
			success: response.ok && body.success !== false,
			data: body.data,
			errorCode: body.error?.code,
			retryAfter,
		}
	}

	async createDeviceLoginTransaction(
		device: {
			name: string
			platform: string
			client_version: string
		},
		baseUrl?: string,
	): Promise<LoginServiceResult<DeviceLoginTransaction>> {
		const targetBaseUrl = baseUrl?.trim() ? normalizeBaseUrl(baseUrl) : await this.resolveBaseUrl()
		return this.request<DeviceLoginTransaction>(
			joinUrl(targetBaseUrl, ["/login-service/api/v1/device/login/transactions"]),
			{ method: "POST", body: JSON.stringify({ mode: "browser", device }) },
		)
	}

	async claimDeviceLoginTransaction(
		transaction: Pick<DeviceLoginTransaction, "result_url" | "claim_secret">,
	): Promise<LoginServiceResult<DeviceLoginCredentials | { status: string }>> {
		return this.request(transaction.result_url, {
			method: "POST",
			body: "{}",
			headers: { Authorization: `Bearer ${transaction.claim_secret}` },
		})
	}

	async cancelDeviceLoginTransaction(
		transaction: Pick<DeviceLoginTransaction, "transaction_id" | "claim_secret">,
		baseUrl: string,
	) {
		const targetBaseUrl = normalizeBaseUrl(baseUrl)
		if (!targetBaseUrl) {
			throw new Error("Cannot cancel LoginService transaction without a bound base URL")
		}
		return this.request<{ transaction_id: string; status: "CANCELLED" }>(
			joinUrl(targetBaseUrl, ["/login-service/api/v1/device/login/transactions", transaction.transaction_id]),
			{
				method: "DELETE",
				headers: { Authorization: `Bearer ${transaction.claim_secret}` },
			},
		)
	}

	async refreshToken(
		refreshToken: string,
		baseUrl: string,
	): Promise<LoginServiceResult<Omit<DeviceLoginCredentials, "transaction_id" | "status">>> {
		const targetBaseUrl = normalizeBaseUrl(baseUrl)
		if (!targetBaseUrl) {
			throw new Error("Cannot refresh LoginService token without a bound base URL")
		}
		return this.request(joinUrl(targetBaseUrl, ["/login-service/api/v1/token/refresh"]), {
			method: "POST",
			body: "{}",
			// The LoginService RT is an opaque secret and must be sent as Bearer.
			headers: { Authorization: `Bearer ${refreshToken}` },
		})
	}
}
