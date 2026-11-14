import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DEV_ENTRY = fileURLToPath(new URL("../dev.ts", import.meta.url));
const HEALTH_TIMEOUT_MS = 90_000;
const STOP_TIMEOUT_MS = 60_000;

let dataDir: string | undefined;
let child: Bun.Subprocess<"inherit", "pipe", "pipe"> | undefined;
let output = "";

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "thinkrail-sighup-data-"));
	output = "";
});

afterEach(async () => {
	if (child && child.exitCode === null) {
		try {
			process.kill(child.pid, "SIGKILL");
		} catch {}
		await child.exited.catch(() => {});
	}
	child = undefined;
	if (dataDir) rmSync(dataDir, { recursive: true, force: true });
	dataDir = undefined;
});

function grabFreePort(): number {
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") });
	const port = probe.port;
	if (port == null) throw new Error("probe failed to bind");
	probe.stop(true);
	return port;
}

async function waitForHealth(port: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/health`);
			if (res.status === 200) return true;
		} catch {}
		await Bun.sleep(500);
	}
	return false;
}

async function waitForExit(child: Bun.Subprocess, timeoutMs: number): Promise<number | null> {
	const started = Date.now();
	while (child.exitCode === null && Date.now() - started < timeoutMs) await Bun.sleep(100);
	return child.exitCode;
}

test.skipIf(process.platform === "win32")(
	"host ignores SIGHUP and still stops on SIGTERM",
	async () => {
		const port = grabFreePort();
		if (!dataDir) throw new Error("missing fixture data directory");
		child = Bun.spawn([process.execPath, DEV_ENTRY], {
			cwd: fileURLToPath(new URL("../..", import.meta.url)),
			env: {
				...process.env,
				THINKRAIL_HOST: "127.0.0.1",
				THINKRAIL_PORT: String(port),
				THINKRAIL_DATA_DIR: dataDir,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const sink = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
			for await (const chunk of stream) output += new TextDecoder().decode(chunk);
		};
		void sink(child.stdout);
		void sink(child.stderr);

		const healthy = await waitForHealth(port, HEALTH_TIMEOUT_MS);
		expect(healthy, `host did not become healthy:\n${output}`).toBe(true);

		process.kill(child.pid, "SIGHUP");
		await Bun.sleep(1500);
		expect(child.exitCode, `host died on SIGHUP:\n${output}`).toBeNull();
		const res = await fetch(`http://127.0.0.1:${port}/health`);
		expect(res.status).toBe(200);

		process.kill(child.pid, "SIGTERM");
		expect(await waitForExit(child, STOP_TIMEOUT_MS)).toBe(0);
	},
	{ timeout: 180_000 },
);
