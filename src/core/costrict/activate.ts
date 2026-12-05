/**
 * ZGSM Core Activation Module
 *
 * Handles the activation and initialization of all ZGSM functionality
 * including codelens providers and command registration.
 */

import * as vscode from "vscode"
import type { ClineProvider } from "../webview/ClineProvider"
import { CostrictCodeLensProvider, codeLensCallBackCommand, codeLensCallBackMoreCommand } from "./codelens"

import {
	configCodeLens,
	updateCodelensConfig,
	initLangSetting,
	printLogo,
	loadLocalLanguageExtensions,
} from "./base/common"
import {
	CostrictAuthApi,
	CostrictAuthCommands,
	CostrictAuthService,
	CostrictAuthStorage,
	LoginServiceApi,
} from "./auth"
import { initCodeReview, disposeGitCommitListener } from "./code-review"
import { initTelemetry } from "./telemetry"
import { initErrorCodeManager } from "./error-code"
import { initNotificationService, NotificationService } from "./notification"
import { Package } from "../../shared/package"
import { createLogger, ILogger, deactivate as loggerDeactivate } from "../../utils/logger"
import {
	connectIPC,
	disconnectIPC,
	onCloseWindow,
	onCostrictLogout,
	onCostrictTokensUpdate,
	startIPCServer,
	stopIPCServer,
} from "./auth/ipc"
import { generateNewSessionClientId } from "../../utils/getClientId"
import { getPanel } from "../../activate/registerCommands"
import { t } from "../../i18n"
import prettyBytes from "pretty-bytes"
import { isCliPatform, isJetbrainsPlatform } from "../../utils/platform"
import { updateDefaultDebug } from "../../utils/getDebugState"
import { COSTRICT_DEFAULT_HEADERS } from "../../shared/headers"
import type { CostrictAuthTokens } from "./auth/types"

const HISTORY_WARN_SIZE = 1000 * 1000 * 1000 * 3

/**
 * Initialization entry
 */
async function initialize(provider: ClineProvider, logger: ILogger) {
	const oldDebug = provider.getValue("debug")
	const codeMode = provider.getValue("costrictCodeMode")

	switch (codeMode) {
		case "plan":
			await provider.setValue("mode", codeMode)
			break
		case "strict":
			await provider.setValue("mode", codeMode)
			break
		default:
			await provider.setValue("mode", "code")
			break
	}

	updateDefaultDebug(oldDebug ?? false)
	// void logger
	CostrictAuthStorage.setProvider(provider)
	CostrictAuthApi.setProvider(provider)
	LoginServiceApi.setProvider(provider)
	CostrictAuthService.setProvider(provider)
	CostrictAuthCommands.setProvider(provider)

	printLogo()
	initLangSetting()
	loadLocalLanguageExtensions()
}

/**
 * Entry function when the ZGSM extension is activated
 */
export async function activate(
	context: vscode.ExtensionContext,
	provider: ClineProvider,
	outputChannel: vscode.OutputChannel,
) {
	const isJetbrains = isJetbrainsPlatform()
	const isVscodePlatform = !isJetbrains && !isCliPatform()
	const logger = createLogger(Package.outputChannel)

	initErrorCodeManager(provider)
	await initialize(provider, logger)
	void startIPCServer()
		.then(() => connectIPC())
		.catch((err) => console.error("IPC startup failed:", err))

	const costrictAuthService = CostrictAuthService.getInstance()
	context.subscriptions.push(costrictAuthService)
	context.subscriptions.push(
		onCostrictTokensUpdate(async (tokens: CostrictAuthTokens) => {
			try {
				if (tokens.base_url) {
					const currentBaseUrl = await costrictAuthService.getActiveBaseUrl()
					if (currentBaseUrl.replace(/\/+$/, "") !== tokens.base_url.replace(/\/+$/, "")) {
						provider.log(
							`Ignored auth tokens from another window for different deployment (${tokens.base_url} !== ${currentBaseUrl})`,
						)
						return
					}
				}
				await costrictAuthService.saveTokens(tokens)
				costrictAuthService.startAutomaticRefresh(tokens)
				provider.log("Auth tokens refreshed from another window")
			} catch (error) {
				provider.log(
					`Failed to apply auth tokens from another window: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		}),
		onCostrictLogout((sessionId: string) => {
			if (generateNewSessionClientId() === sessionId) return
			costrictAuthService.logout(true)
			provider.log(`logout from other window`)
		}),
		onCloseWindow((sessionId: string) => {
			if (generateNewSessionClientId() === sessionId) return
			vscode.commands.executeCommand("workbench.action.closeWindow")
		}),
	)
	const costrictAuthCommands = CostrictAuthCommands.getInstance()
	context.subscriptions.push(costrictAuthCommands)

	costrictAuthCommands.registerCommands(context)
	provider.setCostrictAuthCommands(costrictAuthCommands)

	let loginTip = () => {}
	try {
		const startupAuth = await costrictAuthService.getStartupAuthTokens()

		if (startupAuth) {
			const { tokens, source, baseUrl } = startupAuth
			provider.log(`Login status detected at plugin startup: valid (${tokens.state})`)

			let effectiveBaseUrl = baseUrl
			if (source === "file") {
				if (baseUrl) {
					const profile = provider.getValue("currentApiConfigName")
					if (profile) {
						await provider.providerSettingsManager.saveMergeConfig(
							{ costrictBaseUrl: baseUrl },
							(name) => name === profile,
						)
					}
					await provider.setValue("costrictBaseUrl", baseUrl)
					await provider.postStateToWebview()
					// By design, model cache is not cleared automatically when restoring
					// costrictBaseUrl from auth.json; users refresh the model list manually.
				}
				effectiveBaseUrl =
					effectiveBaseUrl || (await costrictAuthService.getActiveBaseUrl().catch(() => undefined))
				const tokensToSave = effectiveBaseUrl ? { ...tokens, base_url: effectiveBaseUrl } : tokens
				await costrictAuthService.saveTokens(tokensToSave)
				provider.log("Restored login credentials from auth.json")
			} else {
				effectiveBaseUrl = await costrictAuthService.getActiveBaseUrl().catch(() => undefined)
			}

			const tokensForRefresh = effectiveBaseUrl ? { ...tokens, base_url: effectiveBaseUrl } : tokens
			costrictAuthService.startAutomaticRefresh(tokensForRefresh)
			costrictAuthService.updateUserInfo(tokens.access_token)
		} else {
			loginTip = () => {
				costrictAuthService.getTokens().then(async (tokens) => {
					if (!tokens) {
						getPanel()?.webview.postMessage({
							type: "showReauthConfirmationDialog",
							messageTs: new Date().getTime(),
						})
					}
				})
			}
		}
	} catch (error) {
		provider.log("Failed to check login status at startup: " + (error as Error).message)
	}

	initCodeReview(context, provider, outputChannel)
	initTelemetry(provider, {
		...COSTRICT_DEFAULT_HEADERS,
		"User-Agent": `RooCode/3.52.1 ${isJetbrainsPlatform() ? "plugin_intellij" : "plugin_vscode"}/${Package.version}`,
	})

	if (!isCliPatform()) {
		context.subscriptions.push(
			vscode.commands.registerTextEditorCommand(
				codeLensCallBackCommand.command,
				codeLensCallBackCommand.callback(context),
			),
			vscode.commands.registerTextEditorCommand(
				codeLensCallBackMoreCommand.command,
				codeLensCallBackMoreCommand.callback(context),
			),
		)
	}

	if (isVscodePlatform) {
		context.subscriptions.push(vscode.languages.registerCodeLensProvider("*", new CostrictCodeLensProvider()))
		const configChanged = vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration(configCodeLens)) {
				updateCodelensConfig()
			}
		})
		context.subscriptions.push(configChanged)
	}

	void initNotificationService(provider)
	provider.getState().then((state) => {
		const size = (state.taskHistory || []).reduce((p, c) => p + Number(c.size), 0)
		if (size > HISTORY_WARN_SIZE) {
			const btnText = t("common:history.viewAllHistory")
			vscode.window
				.showWarningMessage(t("common:history.warn", { size: prettyBytes(HISTORY_WARN_SIZE) }), btnText)
				.then((selection) => {
					if (btnText === selection) {
						provider.postMessageToWebview({ type: "action", action: "switchTab", tab: "history" })
					}
				})
		}
	})
	void setTimeout(() => {
		loginTip()
	}, 5000)
}

/**
 * Deactivation function for ZGSM
 */
export async function deactivate() {
	void NotificationService.getInstance().stopPeriodicFetch()
	void disposeGitCommitListener()
	void disconnectIPC()
	void stopIPCServer()
	loggerDeactivate()
}
