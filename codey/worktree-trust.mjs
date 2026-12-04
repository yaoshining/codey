import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { applyAgentDirArg } from "../packages/coding-agent/src/cli/agent-dir-arg.ts";
import { parseArgs } from "../packages/coding-agent/src/cli/args.ts";
import { getAgentDir } from "../packages/coding-agent/src/config.ts";
import { SettingsManager } from "../packages/coding-agent/src/core/settings-manager.ts";
import {
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
} from "../packages/coding-agent/src/core/trust-manager.ts";

const version = 1;
const limit = 64 * 1024;
const confirmationTimeout = 60_000;

const supportsMetadataChecks = typeof constants.O_NOFOLLOW === "number" && process.platform !== "win32";
export const worktreeTrustCapability = supportsMetadataChecks ? { codeyWorktreeTrust: version } : {};

function metadataFile(path) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > limit) throw new Error("Invalid worktree registration");
		const bytes = Buffer.alloc(limit + 1);
		const length = readSync(fd, bytes);
		if (length > limit) throw new Error("Oversized worktree registration");
		const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)).trimEnd();
		if (!value || /[\x00-\x1f\x7f]/u.test(value)) throw new Error("Invalid worktree path");
		return value;
	} finally {
		closeSync(fd);
	}
}

function checkoutIdentity(cwd) {
	const checkout = realpathSync(cwd);
	const dotGit = join(checkout, ".git");
	const pointer = metadataFile(dotGit);
	if (!pointer.startsWith("gitdir: ")) return null;
	const worktreeGitDir = realpathSync(resolve(checkout, pointer.slice(8)));
	const registrations = dirname(worktreeGitDir);
	const common = dirname(registrations);
	if (basename(registrations) !== "worktrees" || basename(common) !== ".git") return null;
	const source = dirname(common);
	if (
		realpathSync(resolve(worktreeGitDir, metadataFile(join(worktreeGitDir, "commondir")))) !== common ||
		!lstatSync(common).isDirectory() ||
		!lstatSync(join(common, "HEAD")).isFile() ||
		resolve(worktreeGitDir, metadataFile(join(worktreeGitDir, "gitdir"))) !== dotGit
	) return null;
	const stamp = (path) => {
		const { dev, ino } = lstatSync(path, { bigint: true });
		return `${dev}:${ino}`;
	};
	return { checkout, source, stamp: [checkout, dotGit, worktreeGitDir, common].map(stamp).join("/") };
}

function confirmation(id, cwd) {
	return new Promise((finish) => {
		let input = Buffer.alloc(0);
		const settle = (allowed) => {
			clearTimeout(timer);
			process.stdin.pause();
			process.stdin.off("data", read);
			process.stdin.off("end", ended);
			process.stdin.off("error", ended);
			// The Pi JSONL reader attaches after resources load. Keep already-buffered RPC
			// messages until it attaches, then allow the ordinary stream reader to run.
			const resumeInput = (event) => {
				if (event !== "data") return;
				process.stdin.off("newListener", resumeInput);
				queueMicrotask(() => process.stdin.resume());
			};
			process.stdin.on("newListener", resumeInput);
			finish(allowed);
		};
		const ended = () => settle(false);
		const read = (chunk) => {
			const bytes = Buffer.from(chunk);
			if (input.length + bytes.length > 8192) return settle(false);
			input = Buffer.concat([input, bytes]);
			if (!input.includes(10)) return;
			try {
				const response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input));
				settle(response?.type === "codey_worktree_trust_response" && response.version === version &&
					response.id === id && response.cwd === cwd && response.allow === true);
			} catch {
				settle(false);
			}
		};
		const timer = setTimeout(ended, confirmationTimeout);
		process.stdin.on("data", read);
		process.stdin.once("end", ended);
		process.stdin.once("error", ended);
	});
}

function send(frame) {
	process.stdout.write(`${JSON.stringify({ ...frame, version })}\n`);
}

export async function prepareWorktreeTrust(expectedSource, argv) {
	const applied = applyAgentDirArg(argv);
	if (applied.kind !== "ok") throw new Error(applied.message);
	const args = applied.args;
	const parsed = parseArgs(args);
	if (parsed.mode !== "rpc" || parsed.messages.length || parsed.fileArgs.length ||
		args.includes("--") || parsed.print || parsed.help || parsed.version || parsed.listModels !== undefined ||
		parsed.fork || parsed.export || parsed.projectTrustOverride === true || process.stdin.isTTY) {
		throw new Error("Worktree trust is available only during ordinary Codey RPC startup");
	}
	const restricted = () => {
		send({ type: "codey_worktree_trust_ready", allowed: false });
		return { args: [...args, "--no-approve"] };
	};
	if (parsed.projectTrustOverride === false || !supportsMetadataChecks) return restricted();

	const cwd = process.cwd();
	const store = new ProjectTrustStore(getAgentDir());
	let identity;
	const inspect = () => {
		try {
			const current = checkoutIdentity(cwd);
			if (!current || (identity && (identity.checkout !== current.checkout || identity.stamp !== current.stamp ||
				identity.source !== current.source))) return "blocked";
			identity = current;
			const settings = SettingsManager.create(current.checkout, getAgentDir(), { projectTrusted: false });
			const target = store.get(current.checkout);
			const source = store.getEntry(current.source);
			if (settings.drainErrors().length || settings.getDefaultProjectTrust() === "never" ||
				target === false || source?.decision === false) {
				return "blocked";
			}
			if (!hasTrustRequiringProjectResources(current.checkout)) return "empty";
			if (target === true) return "trusted";
			if (!expectedSource || source?.decision !== true || source.path !== current.source) return "unknown";
			// A stale source record cannot grant inherited trust. The checkout's own
			// identity is still verified, so the host may ask about this launch.
			try {
				return realpathSync(expectedSource) === current.source ? "inherited" : "unknown";
			} catch {
				return "unknown";
			}
		} catch {
			return "blocked";
		}
	};
	const state = inspect();
	if (state === "blocked" || state === "empty") return restricted();
	const id = randomUUID();
	if (state === "unknown") {
		send({ type: "codey_worktree_trust_request", id, cwd: identity.checkout });
		if (!(await confirmation(id, identity.checkout))) return restricted();
	}
	if (inspect() === "blocked") return restricted();
	send({ type: "codey_worktree_trust_ready", allowed: true });
	return {
		args,
		factory: (pi) => {
			pi.on("project_trust", ({ cwd: runtimeCwd }) => {
				const current = inspect();
				if (runtimeCwd !== identity.checkout || current === "blocked") return { trusted: "no" };
				if (state === "unknown" || current === "inherited") return { trusted: "yes" };
				return { trusted: current === "trusted" ? "undecided" : "no" };
			});
		},
	};
}
