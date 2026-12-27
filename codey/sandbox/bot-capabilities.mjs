// The capability probe runs before loading the ACP host or model runtime.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSeatbelt } from "./macos/seatbelt.mjs";

const isolation = { protocolVersion: 1, mcpIsolation: "gateway_only", skillsIsolation: "allowlist_only" };
export const strictBotCapability = { ...isolation, sandbox: "read-only", mode: "supervised" };

export const strictWritableCapability = {
	...isolation, protocolVersion: 2, sandbox: "workspace-write", backend: "darwin-seatbelt",
	approval: "acp_request_permission_once", approvalTools: ["edit", "write", "bash", "mcp"], workerNetwork: "deny",
};

export const strictPermissionModes = ["approval-required", "auto-accept-edits", "auto", "full-access"];
export const strictPermissionCapability = {
	...strictWritableCapability, protocolVersion: 3, approval: "bounded_permission_modes",
	permissionSemantics: "workspace_bound",
};

export async function runWritablePreflight(signal) {
	const root = mkdtempSync("/private/tmp/codey-bot-write-probe-");
	try {
		const workspace = join(root, "workspace");
		mkdirSync(workspace);
		const sandbox = await openSeatbelt(workspace, root, signal, {
			permissionCeiling: "workspace-write", strictWritable: true,
		});
		sandbox.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function probeWritable(platform) {
	let reasons = ["sandbox_unsupported_platform"];
	if (platform === "darwin") {
		// Even synchronous filesystem cleanup must not run on the v1 probe's event loop.
		const entry = fileURLToPath(new URL("./bot-probe-entry.mjs", import.meta.url));
		const child = spawn(process.execPath, [entry, "--writable-preflight"], { stdio: "ignore" });
		const result = new Promise((resolve) => {
			child.once("error", () => resolve(["writable_sandbox_preflight_failed"]));
			child.once("exit", (code) => resolve(code === 0 ? [] : ["writable_sandbox_preflight_failed"]));
		});
		let timer;
		// Leave time for launch and JSON output within Y3 Code's 3s outer probe budget.
		const deadline = new Promise((resolve) => {
			timer = setTimeout(() => {
				child.unref();
				child.kill("SIGTERM");
				resolve(["writable_sandbox_preflight_timeout"]);
			}, 2000).unref();
		});
		try { reasons = await Promise.race([result, deadline]); }
		finally { clearTimeout(timer); }
	}
	return {
		...strictWritableCapability, status: reasons.length ? "unavailable" : "supported",
		runtimeModes: reasons.length ? [] : ["approval-required"], reasons,
	};
}

async function probeReadOnly(platform) {
	let reasons = ["sandbox_unsupported_platform"];
	if (platform === "darwin") {
		let root;
		try {
			root = mkdtempSync("/private/tmp/codey-bot-probe-");
			const workspace = join(root, "workspace");
			mkdirSync(workspace);
			const fixture = join(workspace, "read-probe");
			writeFileSync(fixture, "sandbox probe");
			const sandbox = await openSeatbelt(workspace, root, undefined, {
				permissionCeiling: "read-only", strictReadOnly: true, readProbe: fixture,
			});
			sandbox.close();
			reasons = [];
		} catch {
			reasons = ["sandbox_preflight_failed"];
		} finally {
			if (root) {
				try { rmSync(root, { recursive: true, force: true }); }
				catch { reasons = ["sandbox_preflight_failed"]; }
			}
		}
	}
	return reasons;
}

export async function probeBotCapabilities() {
	const platform = process.platform;
	const [strictWritable, reasons] = await Promise.all([probeWritable(platform), probeReadOnly(platform)]);
	const strictPermissions = {
		...strictPermissionCapability, status: strictWritable.status,
		runtimeModes: strictWritable.status === "supported" ? strictPermissionModes : [], reasons: strictWritable.reasons,
	};
	return { ...isolation, platform, readOnlySandbox: reasons.length ? "unavailable" : "supported", reasons, strictWritable, strictPermissions };
}
