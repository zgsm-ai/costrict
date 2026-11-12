import fs from "fs"
import os from "os"
import path from "path"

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

export const writeCostrictRuntimeAuth = async (accessToken: string, refreshToken: string) => {
	const homeDir = os.homedir()

	if (!homeDir) {
		throw new Error("Unable to determine user home directory path")
	}

	const tokenDir = path.join(homeDir, ".costrict", "share")
	if (!fs.existsSync(tokenDir)) {
		fs.mkdirSync(tokenDir, { recursive: true })
	}

	const tokenFilePath = path.join(tokenDir, "auth.json")
	const jwt = jwtDecode(accessToken) as any
	const { costrictBaseUrl } = await CostrictAuthApi.getInstance().getApiConfiguration()
	const baseUrl = costrictBaseUrl || CostrictAuthConfig.getInstance().getDefaultApiBaseUrl()

	const config = {
		id: jwt.id,
		name: jwt.displayName,
		access_token: accessToken,
		refresh_token: refreshToken,
		machine_id: getClientId(),
		base_url: baseUrl,
	}

	fs.writeFileSync(tokenFilePath, JSON.stringify(config, null, 2), "utf8")
}
