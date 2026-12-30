import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { createWorkerScope, loopbackListener, prepareReaper, runSeatbelt } from "./seatbelt.mjs";

// PR #105: the host startup handshake must reject a failure to terminate a
// live marked descendant, even when marker verification itself succeeds.
test("managed host startup rejects failure of the real descendant cleanup phase", { skip: process.platform !== "darwin" }, async () => {
	const root = mkdtempSync("/private/tmp/codey-host-cleanup-test-");
	const workspace = join(root, "workspace"), scopeDir = join(root, "scope");
	const reaper = join(root, "reap"), failingReaper = join(root, "reap-fail"), policy = join(root, "host.sbpl");
	const listener = createServer((socket) => socket.destroy());
	let scope;
	try {
		mkdirSync(workspace);
		mkdirSync(scopeDir);
		await prepareReaper(reaper, root);
		// Keep=0 is final cleanup after failure; use the original native helper
		// so the fixture never leaves its detached descendant behind.
		writeFileSync(failingReaper, [
			"#!/bin/sh",
			'if [ "$4" = reap ] && [ "$3" != 0 ]; then exit 1; fi',
			`exec "${reaper}" "$@"`,
			"",
		].join("\n"), { mode: 0o700, flag: "wx" });
		writeFileSync(policy, `(version 1)
(allow default)
(deny system-mac-syscall (mac-policy-name "Sandbox"))
(allow file-read-data (literal (param "SCOPE_MARKER")))
(deny file-read-data (literal (param "SCOPE_CONTROL")))
(deny file-write* (subpath (param "SCOPE_ROOT")))
`, { mode: 0o600, flag: "wx" });
		scope = createWorkerScope(failingReaper, scopeDir);
		const port = await loopbackListener(listener);
		await assert.rejects(runSeatbelt({
			workspace, node: realpathSync(process.execPath), policy, params: { SCOPE_ROOT: root },
			name: "ready", args: { hostManagedPort: port, hostManagedNetwork: true }, scope,
			env: { HOME: "/var/empty", PATH: "/usr/bin:/bin", CODEY_SCOPED_WORKER: "ready" },
		}), /scope verification or startup cleanup failed/);
		assert.equal(scope.cleanupFailed, false);
	} finally {
		listener.close();
		if (!scope?.cleanupFailed) rmSync(root, { recursive: true, force: true });
	}
});
