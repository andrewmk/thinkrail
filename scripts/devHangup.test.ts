import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const BOOT_TIMEOUT_MS = 180_000;
const STOP_TIMEOUT_MS = 60_000;

function grabFreePort(): number {
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") });
	const port = probe.port;
	if (port == null) throw new Error("probe failed to bind");
	probe.stop(true);
	return port;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

// Best-effort recursive kill of a process and its descendants (Linux /proc only —
// the test is skipped on win32, where it never runs).
function killTree(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(pid, signal);
	} catch {}
	try {
		const children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
			.trim()
			.split(/\s+/)
			.filter(Boolean);
		for (const child of children) killTree(Number(child), signal);
	} catch {}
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

test.skipIf(process.platform === "win32")(
	"dev stack survives a terminal hang-up (job-group SIGHUP) and stops on SIGTERM",
	async () => {
		const hostPort = grabFreePort();
		const dataDir = mkdtempSync(join(tmpdir(), "thinkrail-devhangup-data-"));
		let output = "";
		// Detached: the launcher leads its own process group, exactly like a
		// `nohup bun run dev &` job. SIGHUP to -pid reproduces the shell's
		// hang-up exit delivering SIGHUP to the whole job group.
		const child = Bun.spawn([process.execPath, join(REPO_ROOT, "scripts/dev.ts")], {
			cwd: REPO_ROOT,
			env: {
				...process.env,
				THINKRAIL_HOST: "127.0.0.1",
				THINKRAIL_PORT: String(hostPort),
				THINKRAIL_DATA_DIR: dataDir,
			},
			stdout: "pipe",
			stderr: "pipe",
			detached: true,
		});
		const sink = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
			for await (const chunk of stream) output += new TextDecoder().decode(chunk);
		};
		void sink(child.stdout);
		void sink(child.stderr);
		try {
			const healthy = await waitForHealth(hostPort, BOOT_TIMEOUT_MS);
			expect(healthy, `dev stack did not become healthy:\n${output}`).toBe(true);
			expect(isAlive(child.pid)).toBe(true);

			// The terminal hang-up: SIGHUP to the launcher's whole job group.
			process.kill(-child.pid, "SIGHUP");
			await Bun.sleep(2000);
			expect(isAlive(child.pid), `launcher died on job-group SIGHUP:\n${output}`).toBe(true);
			const res = await fetch(`http://127.0.0.1:${hostPort}/health`);
			expect(res.status, `host no longer serves after hang-up:\n${output}`).toBe(200);

			// The intentional stop still works: SIGTERM to the launcher tears
			// down the detached turbo tree.
			process.kill(child.pid, "SIGTERM");
			const deadline = Date.now() + STOP_TIMEOUT_MS;
			while (child.exitCode === null && Date.now() < deadline) await Bun.sleep(100);
			expect(child.exitCode, `launcher did not stop on SIGTERM:\n${output}`).not.toBeNull();

			const closed = await waitForPortClosed(hostPort, STOP_TIMEOUT_MS);
			expect(closed, `host port stayed open after stop:\n${output}`).toBe(true);
		} finally {
			killTree(child.pid, "SIGKILL");
			rmSync(dataDir, { recursive: true, force: true });
		}
	},
	{ timeout: 300_000 },
);

async function waitForPortClosed(port: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			await fetch(`http://127.0.0.1:${port}/health`);
			await Bun.sleep(500);
		} catch {
			return true;
		}
	}
	return false;
}
