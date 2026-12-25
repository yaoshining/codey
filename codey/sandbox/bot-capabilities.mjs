// The capability probe runs before loading the ACP host or model runtime.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openSeatbelt } from "./macos/seatbelt.mjs";

const isolation = { protocolVersion: 1, mcpIsolation: "gateway_only", skillsIsolation: "allowlist_only" };
export const strictBotCapability = { ...isolation, sandbox: "read-only", mode: "supervised" };

export const strictWritableCapability = {
	...isolation, protocolVersion: 2, sandbox: "workspace-write", backend: "darwin-seatbelt",
	approval: "acp_request_permission_once", approvalTools: ["edit", "write", "bash", "mcp"], workerNetwork: "deny",
};

async function probeWritable(platform) {
	let reasons = ["sandbox_unsupported_platform"];
	if (platform === "darwin") {
		const deadline = AbortSignal.timeout(950);
		let root;
		try {
			root = mkdtempSync("/private/tmp/codey-bot-write-probe-");
			const workspace = join(root, "workspace");
			mkdirSync(workspace);
			const sandbox = await openSeatbelt(workspace, root, deadline, {
				permissionCeiling: "workspace-write", strictWritable: true,
			});
			sandbox.close();
			reasons = [];
		} catch {
			reasons = [deadline.aborted ? "writable_sandbox_preflight_timeout" : "writable_sandbox_preflight_failed"];
		} finally {
			if (root) {
				try { rmSync(root, { recursive: true, force: true }); }
				catch { reasons = ["writable_sandbox_preflight_failed"]; }
			}
		}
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
	const [reasons, strictWritable] = await Promise.all([probeReadOnly(platform), probeWritable(platform)]);
	return { ...isolation, platform, readOnlySandbox: reasons.length ? "unavailable" : "supported", reasons, strictWritable };
}
