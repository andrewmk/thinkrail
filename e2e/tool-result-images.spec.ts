import { createHash } from "node:crypto";
import { appendFileSync, realpathSync, utimesSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { PROTOCOL_VERSION } from "@thinkrail/contracts";
import {
	defaultWorkspaceRow,
	enterDefaultWorkspace,
	expandActivityStep,
	openFixtureProject,
} from "./fixtures/app";
import { E2E_FIXTURE_REPO } from "./fixtures/paths";
import { seedWorkspaceSession } from "./fixtures/sessions";
import { E2eWire } from "./fixtures/wire";

const BASE_TS = 1_700_700_000_000;
const IMAGE_PATH = "/tmp/tab-overflow-mockups.png";
const IMAGE_DATA =
	"iVBORw0KGgoAAAANSUhEUgAAAKAAAABaBAMAAADN6EBhAAAALVBMVEURExgcJx1KfzF52UaN/0952kZKfzEcJx09Zyw9ZyxrvUAuSiUuSiVqvUBGeC8W2BlUAAAA4UlEQVRYw2NgGAWjYLAARmUXioFrOpKBLS7UABPg5nFSxTwXD7iBJdQx0EUAZmAKlQxUgBkYQiUDDWAGgjirKUsnPFeAZjggGehHacrjQzPwAsVpeQmqgQcoNnALqoGU5zaWUQOHhoHkZjmHUQNHDRzMBo4WDqMGDrECdtTAUQOHjoGjhcOogUO0BTtq4KiBg9/A0cJhmBu4gWIDj6AauIBiA6/QeOzL5Q5l5nEvQTbQhErjhwEwA1WoZGACzEARKhlYADOQgzrmeSKCdApVDGxAGMieSrlxzoqjMxajgFwAAJtSvgebw8WoAAAAAElFTkSuQmCC";
const IMAGE_HASH = createHash("sha256").update(Buffer.from(IMAGE_DATA, "base64")).digest("hex");

const repoCwd = () => realpathSync(E2E_FIXTURE_REPO);

function appendToolImageResult(path: string, sessionId: string): void {
	const toolCallId = `${sessionId}-read-image`;
	const entries = [
		{
			type: "message",
			id: `${sessionId}-m1`,
			parentId: `${sessionId}-m0`,
			timestamp: new Date(BASE_TS + 1_000).toISOString(),
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: IMAGE_PATH } },
				],
				timestamp: BASE_TS + 1_000,
			},
		},
		{
			type: "message",
			id: `${sessionId}-m2`,
			parentId: `${sessionId}-m1`,
			timestamp: new Date(BASE_TS + 2_000).toISOString(),
			message: {
				role: "toolResult",
				toolCallId,
				toolName: "read",
				content: [
					{ type: "text", text: `${IMAGE_PATH}\nRead image file [image/png]` },
					{ type: "image", data: IMAGE_DATA, mimeType: "image/png" },
				],
				isError: false,
				timestamp: BASE_TS + 2_000,
			},
		},
	];
	appendFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	utimesSync(path, new Date(BASE_TS), new Date(BASE_TS));
}

test("an image tool result previews inline and opens full screen", async ({ page }) => {
	await openFixtureProject(page);
	const wire = await E2eWire.connect(Number(new URL(page.url()).port), {
		protocol: PROTOCOL_VERSION,
	});
	try {
		const project = (await wire.request("project.list", {}))[0];
		if (!project) throw new Error("Missing fixture project");
		const workspaces = await wire.request("workspace.list", { projectId: project.id });
		const workspace = workspaces.find((candidate) => candidate.kind === "default");
		if (!workspace) throw new Error("Missing default workspace");

		const chat = seedWorkspaceSession(repoCwd(), {
			name: "image result",
			messages: [{ role: "user", text: "read the mockup image", timestamp: BASE_TS }],
		});
		appendToolImageResult(chat.path, chat.id);

		await expect(defaultWorkspaceRow(page)).toBeVisible();
		await enterDefaultWorkspace(page);
		await expect(page.locator('[data-testid="editor-tab"][data-kind="chat"]')).toHaveCount(1);

		// The transcript read carries a content-addressed ref, never the bytes.
		const refPath = `/session-images/${workspace.id}/${chat.id}/${IMAGE_HASH}`;
		const { messages } = await wire.request("session.getMessages", {
			workspaceId: workspace.id,
			sessionId: chat.id,
		});
		const imageBlocks = messages.flatMap((message) =>
			"content" in message && typeof message.content !== "string"
				? message.content.filter((block) => block.type === "image")
				: [],
		);
		expect(imageBlocks).toHaveLength(1);
		expect(imageBlocks[0]).toEqual({ type: "image", url: refPath, mimeType: "image/png" });

		const step = await expandActivityStep(page, "read");
		const thumbnail = step.getByTestId("tool-result-image-thumbnail");
		await expect(thumbnail).toBeVisible();
		await expect(thumbnail).toHaveAttribute("src", new RegExp(`${refPath}$`));
		// The browser fetched the bytes from the ref — the image actually loads.
		expect(await thumbnail.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(
			0,
		);

		const fullScreen = step.getByTestId("tool-result-image-fullscreen");
		await expect(fullScreen).toHaveAccessibleName(`View ${IMAGE_PATH} full screen`);
		await fullScreen.click();

		const dialog = page.getByTestId("tool-result-image-dialog");
		await expect(dialog).toBeVisible();
		await expect(dialog.getByRole("img", { name: IMAGE_PATH })).toHaveAttribute(
			"src",
			new RegExp(`${refPath}$`),
		);
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
		await expect(fullScreen).toBeFocused();
	} finally {
		wire.close();
	}
});
