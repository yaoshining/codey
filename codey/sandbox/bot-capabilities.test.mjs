import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the ACP capability probe exits while writable preflight cleanup is blocked", { skip: process.platform !== "darwin" }, () => {
	const root = mkdtempSync(join(tmpdir(), "codey-probe-test-"));
	try {
		const cleanupStarted = join(root, "cleanup-started");
		mkdirSync(join(root, "macos"));
		for (const name of ["bot-capabilities.mjs", "bot-probe-entry.mjs"]) {
			copyFileSync(new URL(name, import.meta.url), join(root, name));
		}
		writeFileSync(join(root, "macos", "seatbelt.mjs"), `
import { writeFileSync } from "node:fs";
export async function openSeatbelt(_workspace, _home, _signal, options) {
	return { close() {
		if (!options.strictWritable) return;
		writeFileSync(${JSON.stringify(cleanupStarted)}, "");
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);
	} };
}
`);
		writeFileSync(join(root, "macos", "host-managed.mjs"), `
export async function runHostManagedPreflight() { throw new Error("host helper unavailable"); }
`);
		const start = performance.now();
		const result = spawnSync(process.execPath, [join(root, "bot-probe-entry.mjs")], { encoding: "utf8", timeout: 4000 });
		const elapsed = performance.now() - start;
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		assert.ok(existsSync(cleanupStarted), "the writable cleanup must actually run");
		assert.ok(elapsed >= 1800 && elapsed < 2750, `probe took ${Math.round(elapsed)}ms`);
		const { strictWritable, strictPermissions, strictHostAccess, ...v1 } = JSON.parse(result.stdout);
		assert.equal(strictHostAccess.status, "unsupported");
		assert.deepEqual(strictHostAccess.runtimeModes, []);
		assert.deepEqual(strictHostAccess.reasons, ["host_managed_preflight_failed"]);
		assert.equal(strictPermissions.status, "unavailable");
		assert.deepEqual(strictPermissions.runtimeModes, []);
		assert.deepEqual(v1, {
			protocolVersion: 1, platform: "darwin", readOnlySandbox: "supported", reasons: [],
			mcpIsolation: "gateway_only", skillsIsolation: "allowlist_only",
		});
		assert.equal(strictWritable.status, "unavailable");
		assert.deepEqual(strictWritable.runtimeModes, []);
		assert.deepEqual(strictWritable.reasons, ["writable_sandbox_preflight_timeout"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
