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

export class LoginServiceApi {
	private static provider?: ClineProvider
	private static instance?: LoginServiceApi

	public static setProvider(provider: ClineProvider): void {
		LoginServiceApi.provider = provider
	}

	public static getInstance(): LoginServiceApi {
		return (LoginServiceApi.instance ??= new LoginServiceApi())
	}

	private async getBaseUrl(): Promise<string> {
		let config: ProviderSettings | undefined
		try {
			config = await LoginServiceApi.provider?.getState().then((state) => state.apiConfiguration)
		} catch {
			// Use the configured default when provider state is unavailable during startup.
		}
		return config?.costrictBaseUrl?.trim() || CostrictAuthConfig.getInstance().getDefaultApiBaseUrl()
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
		const retryAfterHeader = response.headers.get("retry-after")
		const retryAfter = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : undefined
		return {
			httpStatus: response.status,
			success: response.ok && body.success !== false,
			data: body.data,
			errorCode: body.error?.code,
			retryAfter: Number.isFinite(retryAfter) ? retryAfter : undefined,
		}
	}

	async createDeviceLoginTransaction(device: {
		name: string
		platform: string
		client_version: string
	}): Promise<LoginServiceResult<DeviceLoginTransaction>> {
		const baseUrl = await this.getBaseUrl()
		return this.request<DeviceLoginTransaction>(
			joinUrl(baseUrl, ["/login-service/api/v1/device/login/transactions"]),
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

	async cancelDeviceLoginTransaction(transaction: Pick<DeviceLoginTransaction, "transaction_id" | "claim_secret">) {
		const baseUrl = await this.getBaseUrl()
		return this.request<{ transaction_id: string; status: "CANCELLED" }>(
			joinUrl(baseUrl, ["/login-service/api/v1/device/login/transactions", transaction.transaction_id]),
			{
				method: "DELETE",
				headers: { Authorization: `Bearer ${transaction.claim_secret}` },
			},
		)
	}

	async refreshToken(
		refreshToken: string,
	): Promise<LoginServiceResult<Omit<DeviceLoginCredentials, "transaction_id" | "status">>> {
		const baseUrl = await this.getBaseUrl()
		return this.request(joinUrl(baseUrl, ["/login-service/api/v1/token/refresh"]), {
			method: "POST",
			body: "{}",
			// The LoginService RT is an opaque secret and must be sent as Bearer.
			headers: { Authorization: `Bearer ${refreshToken}` },
		})
	}
}
