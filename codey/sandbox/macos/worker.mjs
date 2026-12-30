// Runs only after the parent has started /usr/bin/sandbox-exec.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { inspectPlanPath, PlanDataLimit } from "../../extensions/plan-read.mjs";
import { discoverSkills, loadSkill } from "./acp-skills.mjs";
import { collectSandboxReview } from "./review-git.mjs";
import { toolDefinitions } from "./tools.mjs";

function deniedWrite(path, flags) {
	try { closeSync(openSync(path, flags)); }
	catch (error) { return error.code === "EACCES" || error.code === "EPERM"; }
	return false;
}

function checkNetwork(port, allowed) {
	return new Promise((resolve) => {
		const socket = connect({ host: "127.0.0.1", port });
		socket.once("connect", () => { socket.destroy(); resolve(allowed); });
		socket.once("error", (error) => resolve(!allowed && (error.code === "EACCES" || error.code === "EPERM")));
	});
}

try {
	const chunks = [];
	let size = 0;
	const scopeHandshake = process.env.CODEY_SCOPED_WORKER === "ready";
	for await (const chunk of process.stdin.iterator({ destroyOnReturn: !scopeHandshake })) {
		size += chunk.length;
		if (size > 1024 * 1024 + Number(scopeHandshake)) throw new Error("Tool request exceeds 1 MiB.");
		chunks.push(chunk);
		if (scopeHandshake && chunk.at(-1) === 10) break;
	}
	const { name, args } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (name === "ready") {
		readdirSync(process.cwd());
		if (args.readProbe !== undefined && readFileSync(args.readProbe, "utf8") !== "sandbox probe") {
			throw new Error("Seatbelt worker could not read the workspace fixture.");
		}
		if (args.writeProbes !== undefined) {
			const [direct, shell] = args.writeProbes;
			let denied = false;
			try { closeSync(openSync(direct, "wx")); }
			catch (error) { denied = error.code === "EACCES" || error.code === "EPERM"; }
			const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", 'set -C; : > "$1"', "probe", shell],
				{ encoding: "utf8", timeout: 5000 });
			if (!denied || result.error || result.status !== 1 || !/Permission denied|Operation not permitted/.test(result.stderr)) {
				throw new Error("Seatbelt did not deny both direct and shell workspace writes.");
			}
		}
		if (args.writable) {
			const { inside, gitCreates, gitOpens, networkPort } = args.writable;
			writeFileSync(inside, "sandbox probe", { flag: "wx" });
			if (!deniedWrite(args.hostProbe, "r+") || !gitCreates.every((path) => deniedWrite(path, "wx")) ||
				!gitOpens.every((path) => deniedWrite(path, "r+")) || !await checkNetwork(networkPort, false)) {
				throw new Error("Seatbelt did not deny external writes, Git writes and worker network.");
			}
		}
		if (args.hostManagedPort !== undefined && !await checkNetwork(args.hostManagedPort, args.hostManagedNetwork)) {
			throw new Error("Managed host loopback policy check failed.");
		}
		if (args.writable || args.hostManagedPort !== undefined) {
			// For managed host access, prove cleanup against a real inherited,
			// detached descendant, not just a query of the worker marker.
			// The probe stays bounded even if the reaper cannot signal it.
			let descendantExited;
			if (args.hostManagedPort !== undefined) {
				const descendant = spawn("/bin/sleep", ["15"], { detached: true, stdio: "ignore" });
				descendantExited = new Promise((resolve) => {
					descendant.once("error", () => resolve(false));
					descendant.once("exit", (_code, signal) => resolve(signal === "SIGKILL"));
				});
				await once(descendant, "spawn");
			}
			console.log('{"checkScope":true}');
			// Stay alive until the host verifies the inherited policy and, for
			// host access, reaps the marked descendant while keeping this worker.
			for await (const _ of process.stdin) { /* Wait for EOF. */ }
			if (descendantExited && !await descendantExited) {
				throw new Error("Managed host startup failed to terminate its marked descendant.");
			}
		}
		if (args.hostManagedPort === undefined) {
			writeFileSync(join(process.env.TMPDIR, "worker-probe"), "sandbox probe");
			let denied = false;
			try {
				readFileSync(args.hostProbe, "utf8");
			} catch (error) {
				denied = error.code === "EACCES" || error.code === "EPERM";
			}
			if (!denied) throw new Error("Seatbelt did not deny access to the host preflight file.");
		}
		console.log(JSON.stringify({ ready: true }));
	} else if (name === "review") {
		const result = collectSandboxReview(process.cwd(), args.git, process.env.TMPDIR, args.metadata, args.base, args.commit, args.list);
		console.log(JSON.stringify(args.list === undefined ? { patches: result } : { targets: result }));
	} else if (name === "plan-inspect") {
		const budget = { remaining: args.remaining };
		let text, limited = false;
		try { text = await inspectPlanPath(process.cwd(), args.tool, args.input, budget); }
		catch (error) { limited = error instanceof PlanDataLimit; }
		console.log(JSON.stringify({ text, limited, remaining: budget.remaining }));
	} else if (name === "acp-skills") {
		console.log(JSON.stringify(discoverSkills(process.cwd(), "project")));
	} else if (name === "acp-skill") {
		console.log(JSON.stringify(loadSkill(process.cwd(), "project", args.name)));
	} else {
		const onBashExit = process.env.CODEY_SCOPED_WORKER === "tool" ? () => console.log('{"bashExited":true}') : undefined;
		const tool = toolDefinitions(process.cwd(), onBashExit).find((definition) => definition.name === name);
		if (!tool) throw new Error("Tool unavailable in the macOS sandbox.");
		const result = await tool.execute("sandbox", args);
		console.log(JSON.stringify({
			content: result.content.filter(({ type }) => type === "text"),
			exitCode: result.structuredContent?.exit_code,
			isError: result.isError === true,
		}));
	}
} catch (error) {
	console.log(JSON.stringify({ error: String(error.message).slice(0, 96 * 1024) }));
}
