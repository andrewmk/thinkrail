import { SESSION_IMAGES_ROUTE } from "@thinkrail/contracts";
import { deriveChildSessionFile } from "pi-delegation";
import {
	delegationRootDir,
	findWorkspaceSessionFile,
	scanSessionFileForImage,
	sessionImageRegistry,
} from "../agent";
import { loadWorkspaces } from "../persistence";
import { head, notFound } from "./fileRoutes";

const HASH = /^[0-9a-f]{64}$/;
/** The hash is the content key: the bytes for a hash never change. */
const IMMUTABLE = "public, max-age=31536000, immutable";

/**
 * Serves a transcript image referenced from a `session.getMessages` /
 * `subagent.getTranscript` response. The session is part of the URL because a
 * ref must stay resolvable after a host restart or registry eviction: the
 * bytes are re-scannable from that session's on-disk transcript.
 */
export async function serveSessionImage(pathname: string): Promise<Response> {
	const workspace = head(pathname.slice(SESSION_IMAGES_ROUTE.length));
	if (workspace === null) return notFound();
	const workspaceId = workspace.segment;
	const next = head(workspace.remainder);
	if (next === null) return notFound();
	let parentSessionId: string | undefined;
	let sessionId: string;
	let hash: string;
	if (next.segment === "child") {
		const parent = head(next.remainder);
		if (parent === null) return notFound();
		const child = head(parent.remainder);
		if (child === null) return notFound();
		parentSessionId = parent.segment;
		sessionId = child.segment;
		hash = child.remainder;
	} else {
		sessionId = next.segment;
		hash = next.remainder;
	}
	if (!HASH.test(hash)) return notFound();
	if (!loadWorkspaces().some((candidate) => candidate.id === workspaceId)) return notFound();
	const sessionFile = parentSessionId
		? deriveChildSessionFile(delegationRootDir(), workspaceId, parentSessionId, sessionId)
		: await findWorkspaceSessionFile(workspaceId, sessionId);
	if (!sessionFile) return notFound();
	const entry = sessionImageRegistry.get(hash) ?? scanSessionFileForImage(sessionFile, hash);
	if (!entry) return notFound();
	const mimeType = entry.mimeType || "application/octet-stream";
	return new Response(entry.bytes, {
		headers: {
			"Content-Type": mimeType,
			"Cache-Control": IMMUTABLE,
			"Content-Length": String(entry.bytes.byteLength),
			"X-Content-Type-Options": "nosniff",
			...(mimeType === "image/svg+xml"
				? { "Content-Security-Policy": "sandbox; default-src 'none'" }
				: {}),
		},
	});
}
