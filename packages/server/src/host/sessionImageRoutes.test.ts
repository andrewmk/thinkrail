import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { deriveChildSessionFile } from "pi-delegation";
import { delegationRootDir, sessionImageRegistry } from "../agent";
import { serveSessionImage } from "./sessionImageRoutes";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x7f]);
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString("base64");
// A second payload that is only ever written to disk: it must come back via
// the transcript re-scan, never from the in-memory registry.
const OTHER_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x7e]);
const OTHER_HASH = createHash("sha256").update(OTHER_BYTES).digest("hex");

let root: string;
let wt: string;
let sessionId: string;
let childFile: string;
const savedEnv = {
	THINKRAIL_DATA_DIR: process.env.THINKRAIL_DATA_DIR,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
};

function messageLine(data: string, id: string): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: {
			role: "user",
			content: [{ type: "image", data, mimeType: "image/png" }],
			timestamp: 1,
		},
	});
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "trpi-session-image-routes-"));
	const dataDir = join(root, "data");
	process.env.THINKRAIL_DATA_DIR = dataDir;
	process.env.PI_CODING_AGENT_DIR = join(root, "pi");
	wt = join(root, "wt");
	mkdirSync(dataDir, { recursive: true });
	mkdirSync(wt, { recursive: true });
	writeFileSync(
		join(dataDir, "workspaces.json"),
		JSON.stringify([
			{
				id: "w1",
				projectId: "p1",
				name: "w1",
				branch: "main",
				worktreePath: wt,
				baseBranch: "main",
				createdAt: 1,
			},
		]),
	);
	const manager = SessionManager.create(wt);
	sessionId = manager.getSessionId();
	const file = manager.getSessionFile();
	if (file === undefined) throw new Error("expected a session file");
	// The header lands only with pi's first append; write it so the file is a
	// real session (listing requires the first line to be the header).
	writeFileSync(
		file,
		`${JSON.stringify({
			type: "session",
			version: 3,
			id: sessionId,
			timestamp: new Date(0).toISOString(),
			cwd: wt,
		})}\n`,
	);
	appendFileSync(
		file,
		`${messageLine(PNG_BASE64, "m-1")}\n${messageLine(Buffer.from(OTHER_BYTES).toString("base64"), "m-2")}\n`,
	);
	// Subagent transcript under the delegation root.
	mkdirSync(join(delegationRootDir(), "w1", "s-1"), { recursive: true });
	const derived = deriveChildSessionFile(delegationRootDir(), "w1", "s-1", "c-1");
	expect(derived).toBeUndefined();
	childFile = join(delegationRootDir(), "w1", "s-1", "sub_c-1.jsonl");
	writeFileSync(childFile, `${messageLine(PNG_BASE64, "m-1")}\n`);
	expect(deriveChildSessionFile(delegationRootDir(), "w1", "s-1", "c-1")).toBe(childFile);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

test("serves a registered payload, cached forever by content hash", async () => {
	const hash = sessionImageRegistry.register(PNG_BASE64, "image/png");
	const response = await serveSessionImage(`/session-images/w1/${sessionId}/${hash}`);
	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("image/png");
	expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
	expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
	expect(response.headers.get("Content-Security-Policy")).toBeNull();
	expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_BYTES);
});

test("recovers an unregistered payload by re-scanning the on-disk transcript", async () => {
	const response = await serveSessionImage(`/session-images/w1/${sessionId}/${OTHER_HASH}`);
	expect(response.status).toBe(200);
	expect(new Uint8Array(await response.arrayBuffer())).toEqual(OTHER_BYTES);
});

test("the subagent form serves from the child transcript", async () => {
	const hash = sessionImageRegistry.register(PNG_BASE64, "image/png");
	const response = await serveSessionImage(`/session-images/w1/child/s-1/c-1/${hash}`);
	expect(response.status).toBe(200);
	expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_BYTES);
	expect(childFile).toBeDefined();
});

test("unknown payloads, workspaces, and sessions are 404s", async () => {
	const hash = sessionImageRegistry.register(PNG_BASE64, "image/png");
	expect(await status(`/session-images/w1/${sessionId}/${"0".repeat(64)}`)).toBe(404);
	expect(await status(`/session-images/unknown-ws/${sessionId}/${hash}`)).toBe(404);
	expect(await status(`/session-images/w1/ghost-session/${hash}`)).toBe(404);
	expect(await status(`/session-images/w1/child/s-1/ghost-child/${hash}`)).toBe(404);
});

test("malformed names and traversal are rejected", async () => {
	const hash = sessionImageRegistry.register(PNG_BASE64, "image/png");
	expect(await status(`/session-images/w1/${sessionId}`)).toBe(404);
	expect(await status(`/session-images/w1/${sessionId}/${hash}/extra`)).toBe(404);
	expect(await status(`/session-images/w1/child/${sessionId}/${hash}`)).toBe(404);
	expect(await status(`/session-images/w1/child/s-1/c-1/${hash}/extra`)).toBe(404);
	expect(await status(`/session-images/w1/${sessionId}/${"0".repeat(63)}X`)).toBe(404);
	expect(await status(`/session-images/w1/${sessionId}/${hash}%2F..%2Fx`)).toBe(404);
	expect(await status(`/session-images/w1/${sessionId}/${hash}..`)).toBe(404);
});

async function status(pathname: string): Promise<number> {
	return (await serveSessionImage(pathname)).status;
}
