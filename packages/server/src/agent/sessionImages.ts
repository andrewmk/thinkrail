import { createHash } from "node:crypto";
import { buildSessionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	type AgentMessage,
	SESSION_IMAGE_REF_PROTOCOL_VERSION,
	SESSION_IMAGES_ROUTE,
	type TranscriptMessage,
	type WireImageRef,
} from "@thinkrail/contracts";
import { loadWorkspaces } from "../persistence";

export interface SessionImageEntry {
	bytes: Uint8Array<ArrayBuffer>;
	mimeType: string;
}

/**
 * Host-wide LRU of transcript image bytes, keyed by sha256 of the decoded
 * bytes (the content hash). Bounded so a long-lived host serving many
 * image-heavy sessions cannot grow unboundedly; evicted bytes are re-scannable
 * from the on-disk session file.
 */
export class SessionImageRegistry {
	private entries = new Map<string, SessionImageEntry>();
	private size = 0;

	constructor(private readonly maxBytes: number = 256 * 1024 * 1024) {}

	register(base64: string, mimeType: string): string {
		const bytes = new Uint8Array(Buffer.from(base64, "base64"));
		const hash = sha256HexBytes(bytes);
		if (this.entries.has(hash)) {
			this.touch(hash);
			return hash;
		}
		this.evictFor(bytes.byteLength);
		this.entries.set(hash, { bytes, mimeType });
		this.size += bytes.byteLength;
		return hash;
	}

	get(hash: string): SessionImageEntry | undefined {
		const entry = this.entries.get(hash);
		if (entry) this.touch(hash);
		return entry;
	}

	clear(): void {
		this.entries.clear();
		this.size = 0;
	}

	private touch(hash: string): void {
		const entry = this.entries.get(hash);
		if (!entry) return;
		this.entries.delete(hash);
		this.entries.set(hash, entry);
	}

	private evictFor(additional: number): void {
		while (this.size + additional > this.maxBytes && this.entries.size > 0) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			const entry = this.entries.get(oldest);
			this.entries.delete(oldest);
			if (entry) this.size -= entry.bytes.byteLength;
		}
	}
}

export const sessionImageRegistry = new SessionImageRegistry();

function sha256HexBytes(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function imagePayload(block: unknown): { data: string; mimeType: string } | null {
	if (block === null || typeof block !== "object") return null;
	const image = block as { type?: unknown; data?: unknown; mimeType?: unknown };
	if (image.type !== "image" || typeof image.data !== "string" || image.data.length === 0)
		return null;
	return { data: image.data, mimeType: typeof image.mimeType === "string" ? image.mimeType : "" };
}

export function supportsSessionImageRefs(protocolVersion: number | undefined): boolean {
	return protocolVersion === undefined || protocolVersion >= SESSION_IMAGE_REF_PROTOCOL_VERSION;
}

export interface TranscriptImageContext {
	workspaceId: string;
	sessionId: string;
	/** Present for a subagent transcript: the URL names its parent session. */
	parentSessionId?: string;
}

export function sessionImageUrl(ctx: TranscriptImageContext, hash: string): string {
	const base = `${SESSION_IMAGES_ROUTE}${encodeURIComponent(ctx.workspaceId)}`;
	return ctx.parentSessionId
		? `${base}/child/${encodeURIComponent(ctx.parentSessionId)}/${encodeURIComponent(ctx.sessionId)}/${hash}`
		: `${base}/${encodeURIComponent(ctx.sessionId)}/${hash}`;
}

function contentBlocks(message: object): unknown[] | null {
	const content = (message as { content?: unknown }).content;
	return Array.isArray(content) ? content : null;
}

/**
 * Replaces every image payload in a transcript with a ref to its bytes,
 * registering the payload in the process-wide registry first.
 */
export function transcriptToWire(
	messages: readonly TranscriptMessage[],
	ctx: TranscriptImageContext,
): TranscriptMessage[] {
	return messages.map((message) => {
		const content = contentBlocks(message);
		if (content === null) return message;
		let changed = false;
		const next = content.map((block) => {
			const payload = imagePayload(block);
			if (payload === null) return block;
			const hash = sessionImageRegistry.register(payload.data, payload.mimeType);
			changed = true;
			return {
				type: "image",
				url: sessionImageUrl(ctx, hash),
				mimeType: payload.mimeType,
			} satisfies WireImageRef;
		});
		return changed ? ({ ...message, content: next } as TranscriptMessage) : message;
	});
}

/**
 * Finds one image payload in an on-disk session file by hash, registering it in
 * the registry. The disk-scan fallback for a cache miss (host restart, LRU
 * eviction) — the transcript file remains the durable source of the bytes.
 */
export function scanSessionFileForImage(
	sessionFile: string,
	hash: string,
): SessionImageEntry | undefined {
	let manager: SessionManager;
	try {
		manager = SessionManager.open(sessionFile);
	} catch {
		return undefined;
	}
	let messages: AgentMessage[];
	try {
		({ messages } = buildSessionContext(manager.getEntries()));
	} catch {
		return undefined;
	}
	for (const message of messages) {
		const content = contentBlocks(message);
		if (content === null) continue;
		for (const block of content) {
			const payload = imagePayload(block);
			if (payload === null) continue;
			const bytes = new Uint8Array(Buffer.from(payload.data, "base64"));
			if (sha256HexBytes(bytes) !== hash) continue;
			const registered = sessionImageRegistry.register(payload.data, payload.mimeType);
			const entry = sessionImageRegistry.get(registered);
			if (entry) return entry;
		}
	}
	return undefined;
}

/** Resolves the on-disk file of a workspace session, if it still exists. */
export async function findWorkspaceSessionFile(
	workspaceId: string,
	sessionId: string,
): Promise<string | null> {
	const workspace = loadWorkspaces().find((candidate) => candidate.id === workspaceId);
	if (!workspace) return null;
	const infos = await SessionManager.list(workspace.worktreePath).catch((): never[] => []);
	return infos.find((info) => info.id === sessionId)?.path ?? null;
}
