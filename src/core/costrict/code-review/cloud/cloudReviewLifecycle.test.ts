import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
	getCurrentAccessToken: vi.fn(),
	getActiveBaseUrl: vi.fn(),
	getDefaultApiBaseUrl: vi.fn(() => "https://default.costrict.example"),
	capturedBuilder: undefined as (() => Promise<any>) | undefined,
}))

vi.mock("vscode", async (importOriginal) => {
	const actual = await importOriginal<typeof import("vscode")>()
	return {
		...actual,
		workspace: {
			...actual.workspace,
			onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose: vi.fn() })),
		},
	}
})

vi.mock("../cloudReviewReportWatcher", () => ({
	setLogger: vi.fn(),
	stopWatching: vi.fn(),
	disposeAll: vi.fn(),
}))

vi.mock("../../auth", () => ({
	CostrictAuthService: {
		getInstance: () => ({
			getCurrentAccessToken: mocks.getCurrentAccessToken,
			getActiveBaseUrl: mocks.getActiveBaseUrl,
		}),
	},
	CostrictAuthConfig: {
		getInstance: () => ({
			getDefaultApiBaseUrl: mocks.getDefaultApiBaseUrl,
		}),
	},
}))

vi.mock("./cloudReviewController", () => ({
	CloudReviewController: vi.fn().mockImplementation((builder: () => Promise<any>) => {
		mocks.capturedBuilder = builder
		return { builder }
	}),
}))

import { initCloudReviewLifecycle } from "./cloudReviewLifecycle"

describe("initCloudReviewLifecycle request options builder", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.capturedBuilder = undefined
		initCloudReviewLifecycle({ subscriptions: [] } as any, {} as any)
	})

	it("uses the active private costrictBaseUrl instead of the default public URL", async () => {
		mocks.getCurrentAccessToken.mockResolvedValue("private-access-token")
		mocks.getActiveBaseUrl.mockResolvedValue("https://private.corp.local/gateway")

		const options = await mocks.capturedBuilder!()

		expect(options.baseURL).toBe("https://private.corp.local/gateway")
		expect(options.headers?.Authorization).toBe("Bearer private-access-token")
	})

	it("does not pair a real token with the default public URL when resolving base URL fails", async () => {
		mocks.getCurrentAccessToken.mockResolvedValue("private-access-token")
		mocks.getActiveBaseUrl.mockRejectedValue(new Error("state unavailable"))

		const options = await mocks.capturedBuilder!()

		expect(options.baseURL).toBe("https://default.costrict.example")
		expect(options.headers?.Authorization).toBe("Bearer ")
	})
})
