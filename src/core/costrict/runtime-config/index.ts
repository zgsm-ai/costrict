import fs from "fs"
import os from "os"
import path from "path"

import type { CostrictAuthTokens } from "../auth/types"
import { jwtDecode } from "jwt-decode"

import { CostrictAuthApi } from "../auth/authApi"
import { CostrictAuthConfig } from "../auth/authConfig"
import { getClientId } from "../../../utils/getClientId"
export { pickFresher } from "./pickFresher"
export type { CostrictTokenPair } from "./pickFresher"

export const readCostrictAccessToken = () => {
	const homeDir = os.homedir()

	if (!homeDir) {
		throw new Error("Unable to determine user home directory path")
	}

	const tokenDir = path.join(homeDir, ".costrict", "share")
	if (!fs.existsSync(tokenDir)) {
		return null
	}

	const tokenFilePath = path.join(tokenDir, "auth.json")
	if (!fs.existsSync(tokenFilePath)) {
		return null
	}

	return JSON.parse(fs.readFileSync(tokenFilePath, "utf8"))
}

/**
 * Persist shared runtime auth credentials to ~/.costrict/share/auth.json.
 *
 * By design, LoginService sessions write the new protocol fields directly to
 * auth.json; legacy CLI/desktop clients that still refresh via old OIDC are
 * intentionally out of scope for backward-compatible refresh interop.
 */
export const writeCostrictRuntimeAuth = async (tokens: CostrictAuthTokens) => {
	const homeDir = os.homedir()

	if (!homeDir) {
		throw new Error("Unable to determine user home directory path")
	}

	const tokenDir = path.join(homeDir, ".costrict", "share")
	if (!fs.existsSync(tokenDir)) {
		fs.mkdirSync(tokenDir, { recursive: true })
	}

	const tokenFilePath = path.join(tokenDir, "auth.json")
	const jwt = jwtDecode(tokens.access_token) as any
	const baseUrl =
		tokens.base_url?.trim().replace(/\/+$/, "") ||
		(await CostrictAuthApi.getInstance().getApiConfiguration()).costrictBaseUrl?.trim().replace(/\/+$/, "") ||
		CostrictAuthConfig.getInstance().getDefaultApiBaseUrl()

	const config = {
		id: jwt.id,
		name: jwt.displayName,
		access_token: tokens.access_token,
		refresh_token: tokens.refresh_token,
		protocol: tokens.protocol ?? "legacy-oidc",
		state: tokens.state,
		subject_id: tokens.subject_id,
		device_session_id: tokens.device_session_id,
		cookie_expires_at: tokens.cookie_expires_at,
		refresh_expires_at: tokens.refresh_expires_at,
		refresh_generation: tokens.refresh_generation,
		machine_id: getClientId(),
		base_url: baseUrl,
	}

	fs.writeFileSync(tokenFilePath, JSON.stringify(config, null, 2), "utf8")
}
