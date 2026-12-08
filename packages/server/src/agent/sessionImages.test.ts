import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_IMAGE_REF_PROTOCOL_VERSION, type TranscriptMessage } from "@thinkrail/contracts";
import {
	SessionImageRegistry,
	scanSessionFileForImage,
	sessionImageUrl,
	supportsSessionImageRefs,
	type TranscriptImageContext,
	transcriptToWire,
} from "./sessionImages";

// Content hash: sha256 of the decoded bytes, matching the registry.
const sha = (base64: string) =>
	createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");

function imagePayload(bytes: number, fill = 1): string {
	return Buffer.alloc(bytes, fill).toString("base64");
}

test("registry keeps entries bounded and evicts the least recently used", () => {
	const registry = new SessionImageRegistry(2048);
	const a = imagePayload(1024, 1);
	const b = imagePayload(1024, 2);
	const c = imagePayload(1024, 3);
	registry.register(a, "image/png");
	registry.register(b, "image/png");
	// Touch A so B becomes the eviction candidate.
	expect(registry.get(sha(a))).toBeDefined();
	const hashC = registry.register(c, "image/png");
	expect(registry.get(sha(a))).toBeDefined();
	expect(registry.get(sha(b))).toBeUndefined();
	expect(registry.get(hashC)).toBeDefined();
});

test("registering the same payload twice yields one entry and the same hash", () => {
	const registry = new SessionImageRegistry();
	const payload = imagePayload(64);
	const first = registry.register(payload, "image/png");
	const second = registry.register(payload, "image/jpeg");
	expect(second).toBe(first);
	expect(registry.get(first)?.bytes.byteLength).toBe(64);
});

test("supportsSessionImageRefs gates on the feature version", () => {
	expect(supportsSessionImageRefs(undefined)).toBe(true);
	expect(supportsSessionImageRefs(SESSION_IMAGE_REF_PROTOCOL_VERSION - 1)).toBe(false);
	expect(supportsSessionImageRefs(SESSION_IMAGE_REF_PROTOCOL_VERSION)).toBe(true);
});

test("sessionImageUrl names the session, and the parent for subagent transcripts", () => {
	const main: TranscriptImageContext = { workspaceId: "ws-1", sessionId: "s-1" };
	expect(sessionImageUrl(main, "abc")).toBe("/session-images/ws-1/s-1/abc");
	const child: TranscriptImageContext = {
		workspaceId: "ws-1",
		parentSessionId: "s-1",
		sessionId: "c-1",
	};
	expect(sessionImageUrl(child, "abc")).toBe("/session-images/ws-1/child/s-1/c-1/abc");
});

test("transcriptToWire replaces image payloads with refs and leaves everything else", () => {
	const data = imagePayload(32);
	const messages: TranscriptMessage[] = [
		{
			role: "user",
			content: [
				{ type: "text", text: "hi" },
				{ type: "image", data, mimeType: "image/png" },
			],
			timestamp: 1,
		},
		{ role: "user", content: "plain string", timestamp: 2 },
	];
	const ctx: TranscriptImageContext = { workspaceId: "ws-1", sessionId: "s-1" };
	const wire = transcriptToWire(messages, ctx);
	expect(wire[0]).toMatchObject({
		role: "user",
		content: [
			{ type: "text", text: "hi" },
			{ type: "image", url: `/session-images/ws-1/s-1/${sha(data)}`, mimeType: "image/png" },
		],
	});
	// No images: the original message object is reused untouched.
	expect(wire[1]).toBe(messages[1]);
});

test("scanSessionFileForImage recovers a payload from an on-disk transcript", () => {
	const dir = mkdtempSync(join(tmpdir(), "trpi-session-images-"));
	try {
		const data = imagePayload(48);
		const file = join(dir, "session.jsonl");
		writeFileSync(
			file,
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "s-1",
					timestamp: new Date(0).toISOString(),
					cwd: dir,
				}),
				JSON.stringify({
					type: "message",
					id: "m-1",
					parentId: null,
					timestamp: new Date(0).toISOString(),
					message: {
						role: "user",
						content: [{ type: "image", data, mimeType: "image/png" }],
						timestamp: 0,
					},
				}),
			].join("\n")}\n`,
		);
		const entry = scanSessionFileForImage(file, sha(data));
		expect(entry?.mimeType).toBe("image/png");
		expect(Buffer.from(entry?.bytes ?? []).toString("base64")).toBe(data);
		expect(scanSessionFileForImage(file, "0".repeat(64))).toBeUndefined();
		expect(scanSessionFileForImage(join(dir, "missing.jsonl"), sha(data))).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
