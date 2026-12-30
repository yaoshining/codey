// Host tools keep OS access; an inherited Seatbelt tag exists only for process cleanup.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createWorkerScope, loopbackListener, prepareReaper, runSeatbelt } from "./seatbelt.mjs";

const policyText = `(version 1)
(allow default)
(deny system-mac-syscall (mac-policy-name "Sandbox"))
(allow file-read-data (literal (param "SCOPE_MARKER")))
(deny file-read-data (literal (param "SCOPE_CONTROL")))
(deny file-write* (subpath (param "SCOPE_ROOT")))
`;
const hostTools = new Set(["read", "ls", "write", "edit", "bash"]);

export async function openHostManaged(workspace, home, startupSignal) {
	if (process.platform !== "darwin") throw new Error("Managed host access requires macOS.");
	const node = realpathSync(process.execPath);
	const hostDir = mkdtempSync("/private/tmp/codey-host-managed-");
	const shellPolicy = join(hostDir, "host-shell.sbpl"), workerPolicy = join(hostDir, "host-worker.sbpl");
	const reaper = join(hostDir, "reap-worker");
	const lifetime = new AbortController();
	const active = new Set();
	let retainHostDir = false;
	const env = { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
		TMPDIR: process.env.TMPDIR ?? "/private/tmp", LANG: process.env.LANG ?? "C", TERM: "dumb",
		...Object.fromEntries(["ADB_SERVER_SOCKET", "ANDROID_HOME", "ANDROID_SDK_ROOT", "SSH_AUTH_SOCK"]
			.filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
	};
	async function run(name, args, signal) {
		const scopedSignal = AbortSignal.any([lifetime.signal, ...[startupSignal, signal].filter(Boolean)]);
		scopedSignal.throwIfAborted();
		const dir = mkdtempSync(join(hostDir, "call-"));
		let scope;
		try {
			scope = createWorkerScope(reaper, dir);
			const policy = name === "bash" || (name === "ready" && args.hostManagedNetwork) ? shellPolicy : workerPolicy;
			return await runSeatbelt({ workspace, node, policy, params: { SCOPE_ROOT: hostDir }, name, args, scope,
				signal: scopedSignal, env: { ...env, CODEY_SCOPED_WORKER: name === "ready" ? "ready" : "tool" } });
		} finally {
			if (scope?.cleanupFailed) {
				retainHostDir = true;
				lifetime.abort();
			} else rmSync(dir, { recursive: true, force: true });
		}
	}
	function execute(name, args, signal) {
		if (!hostTools.has(name)) throw new Error("Tool unavailable in managed host access.");
		const call = run(name, args, signal);
		active.add(call);
		return call.finally(() => active.delete(call));
	}
	async function close() {
		lifetime.abort();
		await Promise.allSettled(active);
		if (retainHostDir) throw new Error(`Managed host cleanup failed; retained markers at ${hostDir}.`);
		rmSync(hostDir, { recursive: true, force: true });
	}
	const listener = createServer((socket) => socket.destroy());
	try {
		// Only the explicit shell channel gets host network; structured file tools stay offline.
		writeFileSync(shellPolicy, policyText, { mode: 0o600, flag: "wx" });
		writeFileSync(workerPolicy, policyText + "(deny network*)\n", { mode: 0o600, flag: "wx" });
		await prepareReaper(reaper, hostDir, startupSignal);
		const port = await loopbackListener(listener, startupSignal);
		const checks = await Promise.allSettled([true, false].map((hostManagedNetwork) =>
			run("ready", { hostManagedPort: port, hostManagedNetwork })));
		for (const check of checks) {
			if (check.status === "rejected") throw check.reason;
			if (!check.value.ready) throw new Error("Managed host worker did not complete its startup check.");
		}
		return { accessScope: "host", execute, close };
	} catch (error) {
		await close();
		throw error;
	} finally {
		listener.close();
	}
}

export async function runHostManagedPreflight(signal) {
	const workspace = mkdtempSync("/private/tmp/codey-host-access-probe-");
	try {
		const host = await openHostManaged(workspace, "/var/empty", signal);
		await host.close();
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
}
