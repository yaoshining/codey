// Run bounded tools under the fixed macOS backend, using pipes and an allowlisted environment.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, opendirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { reviewGitDirectories } from "./review-git.mjs";

export const install = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)));
const backend = "/usr/bin/sandbox-exec";
const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const profile = fileURLToPath(new URL("./profile.sbpl", import.meta.url));
const reviewRules = fileURLToPath(new URL("./review.sbpl", import.meta.url));
const resolver = pathToFileURL(join(install, "packages/coding-agent/src/experimental/source-resolver.ts")).href;
const outputLimit = 1024 * 1024;
const exec = promisify(execFile);
const reaperSource = fileURLToPath(new URL("./reap-worker.c", import.meta.url));
const bundledReaper = fileURLToPath(new URL("./reap-worker.release", import.meta.url));

export async function prepareReaper(reaper, hostDir, signal) {
	signal?.throwIfAborted();
	const marker = join(install, ".codey-release.json");
	if (lstatSync(marker, { throwIfNoEntry: false })) {
		// A versioned release includes the native helper built from the reviewed
		// source. Do not run a replacement from PATH or silently compile on error.
		const manifest = JSON.parse(readFileSync(marker, "utf8"));
		const stat = lstatSync(bundledReaper);
		if (manifest.format !== "codey-release-v1" || manifest.platform !== `darwin-${process.arch}` ||
			!stat.isFile() || stat.size <= 0 || stat.size > 1024 * 1024 ||
			!/^[a-f0-9]{64}$/.test(manifest.reaperSha256 ?? "")) throw new Error("Invalid bundled process cleanup helper.");
		const contents = readFileSync(bundledReaper);
		if (createHash("sha256").update(contents).digest("hex") !== manifest.reaperSha256) throw new Error("Bundled process cleanup helper checksum mismatch.");
		writeFileSync(reaper, contents, { mode: 0o700, flag: "wx" });
		return;
	}
	// Source installations still build the fixed helper from the trusted runtime.
	await exec("/usr/bin/cc", ["-O2", "-Wall", "-Wextra", "-Werror", reaperSource, "-o", reaper], {
		cwd: hostDir, env: { PATH: "/usr/bin:/bin", HOME: "/var/empty", TMPDIR: hostDir }, timeout: 30000, signal,
	});
}


export async function loopbackListener(server, signal) {
	signal?.throwIfAborted();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen({ host: "127.0.0.1", port: 0, signal }, resolve);
		const aborted = () => reject(signal.reason);
		signal?.addEventListener("abort", aborted, { once: true });
		server.once("close", () => signal?.removeEventListener("abort", aborted));
	});
	return server.address().port;
}

export class SeatbeltUnavailableError extends Error {}

export function systemDyldCache() {
	for (const prefix of ["/System/Cryptexes/OS", "/System/Volumes/Preboot/Cryptexes/OS", "/private/preboot/Cryptexes/OS"]) {
		try {
			const path = realpathSync(join(prefix, "System/Library/dyld"));
			if (path.startsWith("/System/Volumes/Preboot/") || path.startsWith("/private/preboot/")) return path;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
	return "/System/Library/dyld";
}

export function contains(root, path) {
	const child = relative(root, path);
	return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith("../"));
}

export function appleGit() {
	const path = realpathSync(execFileSync("/usr/bin/xcrun", ["--find", "git"], {
		cwd: "/", env: { HOME: "/var/empty", PATH: "/usr/bin:/bin" }, encoding: "utf8",
		timeout: 5000, maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"],
	}).trim());
	if (!/^\/(?:Applications\/[^/]+\.app\/Contents\/Developer\/(?:Toolchains\/[^/]+\/)?|Library\/Developer\/CommandLineTools\/)usr\/bin\/git$/.test(path)) {
		throw new Error("This feature needs Git from Xcode or the Apple Command Line Tools.");
	}
	return path;
}

// The outer managed path itself contains .codey. Keep all other protected names
// and deny new .codey directories even inside the selected managed checkout.
export function managedProfile() {
	return readFileSync(profile, "utf8").replace("|[.][cC][oO][dD][eE][yY]", "") + `
(deny file-read-data file-write*
  (require-all
    (regex #"/[.][cC][oO][dD][eE][yY](/|$)")
    (require-not (subpath (param "WORKSPACE")))))
(deny file-read* file-write*
  (regex #"/[.][cC][oO][dD][eE][yY]/.*/[.][cC][oO][dD][eE][yY](/|$)"))
`;
}

export function validateWorkspaceRoots(workspace, hostHome, node = realpathSync(process.execPath)) {
	for (const path of [hostHome, "/private/tmp", install, node, "/System", "/usr", "/bin", "/opt/homebrew"]) {
		if (contains(workspace, path)) throw new Error("Choose a workspace that excludes Home, the runtime and system directories.");
	}
	if ([install, "/System", "/usr", "/bin", "/opt/homebrew"].some((path) => contains(path, workspace))) {
		throw new Error("Choose a project outside the runtime and system directories.");
	}
}

function validateWritableTree(workspace) {
	// Seatbelt checks paths, not all names for an inode. Refuse existing aliases
	// to writable files; the profile prevents the worker from creating new hard links.
	const pending = [workspace];
	while (pending.length) {
		const dir = opendirSync(pending.pop());
		try {
			for (let entry; (entry = dir.readSync());) {
				const path = join(dir.path, entry.name);
				const stat = lstatSync(path);
				if (entry.name.toLowerCase() === ".git") {
					if (stat.isSymbolicLink()) throw new Error("A symlinked .git directory is unsupported.");
					continue;
				}
				if (stat.isDirectory()) pending.push(path);
				else if (stat.nlink > 1) throw new Error("Strict writable Seatbelt does not allow hard-linked workspace files.");
			}
		} finally { dir.closeSync(); }
	}
}

export async function openSeatbelt(workspace, hostHome, signal, {
	permissionCeiling, planInspection = false, strictReadOnly = false, readProbe, strictWritable = false, skillsManifest, scratchRoot,
} = {}) {
	if (strictReadOnly && (permissionCeiling !== "read-only" || planInspection)) {
		throw new Error("Strict Seatbelt requires an exclusively read-only worker.");
	}
	if (strictWritable && (permissionCeiling !== "workspace-write" || strictReadOnly || planInspection)) {
		throw new Error("Invalid strict writable Seatbelt configuration.");
	}
	const node = realpathSync(process.execPath);
	validateWorkspaceRoots(workspace, hostHome, node);
	const brew = ["/opt/homebrew", "/usr/local"].find((path) => node.startsWith(`${path}/Cellar/node`));
	const gitFile = join(workspace, ".git");
	const gitStat = lstatSync(gitFile, { throwIfNoEntry: false });
	let privateGitDir, commonGitDir;
	if (gitStat?.isSymbolicLink()) throw new Error("A symlinked .git directory is unsupported.");
	if (gitStat?.isFile()) {
		if (gitStat.size > 4096) throw new Error("The linked worktree's .git pointer is too large.");
		const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(gitFile, "utf8"));
		const privateDir = pointer && realpathSync.native(resolve(workspace, pointer[1]));
		if (!privateDir || contains(workspace, privateDir)) {
			throw new Error("The linked worktree must keep its Git metadata outside the writable workspace.");
		}
		privateGitDir = privateDir;
		const commonFile = join(privateDir, "commondir");
		const commonStat = lstatSync(commonFile, { throwIfNoEntry: false });
		if (commonStat) {
			if (!commonStat.isFile() || commonStat.size > 4096) throw new Error("Unsupported Git common directory pointer.");
			const common = readFileSync(commonFile, "utf8").replace(/\r?\n$/, "");
			commonGitDir = common && !/[\r\n]/.test(common) && realpathSync.native(resolve(privateDir, common));
			if (!commonGitDir || contains(workspace, commonGitDir)) {
				throw new Error("The linked worktree's common Git directory must be outside the writable workspace.");
			}
		}
	}
	if (!lstatSync(backend, { throwIfNoEntry: false })?.isFile()) {
		throw new SeatbeltUnavailableError("The macOS Seatbelt launcher /usr/bin/sandbox-exec is unavailable.");
	}

	if (strictWritable) {
		if (gitStat && !gitStat.isDirectory() && !gitStat.isFile()) throw new Error("The .git entry must be a directory or a regular file.");
		validateWritableTree(workspace);
	}
	const dyldCache = systemDyldCache();
	const hostDir = mkdtempSync("/private/tmp/codey-sandbox-host-");
	const scratch = scratchRoot ?? mkdtempSync("/private/tmp/codey-sandbox-worker-");
	let retainHostDir = false;
	const close = () => {
		// The worker can populate its directory with links. rmSync removes those links themselves.
		rmSync(scratch, { recursive: true, force: true });
		if (!retainHostDir) rmSync(hostDir, { recursive: true, force: true });
	};
	const params = {
		WORKSPACE: workspace, SCRATCH: scratch, INSTALL: install, NODE: node,
		TOOLCHAIN: brew ? `${brew}/Cellar` : "/dev/null",
		TOOLCHAIN_LINKS: brew ? `${brew}/opt` : "/dev/null",
		DYLD_CACHE: dyldCache,
		...(strictWritable ? {
			GIT_PRIVATE: privateGitDir ?? gitFile, GIT_COMMON: commonGitDir ?? gitFile,
			SKILLS_MANIFEST: skillsManifest ?? join(hostDir, "unused-manifest"),
		} : {}),
	};
	const env = {
		HOME: join(scratch, "home"), TMPDIR: scratch, LANG: "C", TERM: "dumb",
		PATH: [...new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin", dirname(node), dirname(process.execPath),
			"/opt/homebrew/bin", "/usr/local/bin"])].join(":"),
		// Shared OpenSSL builds can otherwise open a host config during Node startup.
		// Pass an empty config to the worker and its children, without changing the host.
		OPENSSL_CONF: "/dev/null",
	};
	// Only a canonical managed checkout at the expected depth can use the managed profile.
	const pool = join(hostHome, ".codey", "worktrees");
	const bucket = dirname(workspace);
	const managed = dirname(bucket) === pool && /^task-[A-Za-z0-9]{6}$/.test(bucket.slice(pool.length + 1)) && gitStat?.isFile();
	const workerProfile = strictWritable ? join(hostDir, "strict-writable.sbpl") :
		managed ? join(hostDir, "managed.sbpl") : profile;
	const readOnlyProfile = join(hostDir, "read-only.sbpl");
	const reaper = strictWritable ? join(hostDir, "reap-worker") : undefined;
	async function run(policy, name, args, signal) {
		if (!reaper) return runSeatbelt({ workspace, node, params, env, policy, name, args, signal });
		signal?.throwIfAborted();
		const dir = mkdtempSync(join(scratch, "call-"));
		let scopeDir, scope;
		try {
			scopeDir = mkdtempSync(join(hostDir, "call-"));
			scope = createWorkerScope(reaper, scopeDir);
			const home = join(dir, "home");
			mkdirSync(home, { mode: 0o700 });
			return await runSeatbelt({ workspace, node, params: { ...params, SCRATCH: dir },
				env: { ...env, HOME: home, TMPDIR: dir, CODEY_SCOPED_WORKER: name === "ready" ? "ready" : "tool" }, policy, name, args, signal,
				scope });
		} finally {
			if (scope?.cleanupFailed) retainHostDir = true;
			rmSync(dir, { recursive: true, force: true });
			if (scopeDir && !scope?.cleanupFailed) rmSync(scopeDir, { recursive: true, force: true });
		}
	}
	const execute = (name, args, signal) => run(workerProfile, name, args, signal);
	const executeReadOnly = (name, args, signal) => run(readOnlyProfile, name, args, signal);
	let reviewPolicy;
	async function collectReview(signal, args) {
		signal.throwIfAborted();
		const metadata = reviewGitDirectories(workspace);
		if (!reviewPolicy) {
			// Resolve the system tool without Git or project discovery on the host.
			const git = appleGit();
			const path = join(hostDir, "review.sbpl");
			writeFileSync(path, `${readFileSync(workerProfile, "utf8")}\n${readFileSync(reviewRules, "utf8")}`, { mode: 0o600, flag: "wx" });
			reviewPolicy = { path, git };
		}
		const reviewScratch = mkdtempSync("/private/tmp/codey-sandbox-review-");
		try {
			const home = join(reviewScratch, "home");
			mkdirSync(home, { mode: 0o700 });
			return await runSeatbelt({
				workspace, node, params: {
					...params, SCRATCH: reviewScratch, REVIEW_GIT: reviewPolicy.git,
					REVIEW_GIT_LIB: join(dirname(dirname(reviewPolicy.git)), "lib"),
					REVIEW_GIT_POINTER: gitFile, REVIEW_INDEX_DIR: metadata.indexDir, REVIEW_COMMON_DIR: metadata.commonDir,
				},
				env: { ...env, HOME: home, TMPDIR: reviewScratch },
				policy: reviewPolicy.path, name: "review", args: { git: reviewPolicy.git, metadata, ...args }, signal,
			});
		} finally {
			rmSync(reviewScratch, { recursive: true, force: true });
		}
	}
	try {
		mkdirSync(env.HOME, { mode: 0o700 });
		if (strictWritable || managed) {
			const base = managed ? managedProfile() : readFileSync(profile, "utf8");
			const writableRules = strictWritable ? `
(deny network*)
; The inherited policy identifies even children that change session, cwd or environment.
(deny system-mac-syscall (mac-policy-name "Sandbox"))
(allow file-read-data (literal (param "SCOPE_MARKER")))
(deny file-read-data (literal (param "SCOPE_CONTROL")))
(deny file-link)
(deny file-write-unlink (literal (param "WORKSPACE")))
(deny file-read* file-write* (literal (param "SKILLS_MANIFEST"))
  (subpath (param "GIT_PRIVATE")) (subpath (param "GIT_COMMON")))
` : "";
			writeFileSync(workerProfile, base + writableRules, { flag: "wx", mode: 0o600 });
		}
		if (permissionCeiling !== undefined || planInspection) {
			const rules = '\n(deny file-write* (subpath (param "WORKSPACE")))\n';
			writeFileSync(readOnlyProfile, readFileSync(workerProfile, "utf8") + rules, { flag: "wx", mode: 0o600 });
		}
		const hostProbe = join(hostDir, "denied-probe");
		writeFileSync(hostProbe, "sandbox probe", { mode: 0o600 });
		if (readFileSync(hostProbe, "utf8") !== "sandbox probe") throw new Error("Host preflight file is unreadable.");
		const writeProbes = strictReadOnly ? [0, 1].map(() => join(workspace, `codey-write-probe-${randomUUID()}`)) : [];
		const probeDir = strictWritable ? mkdtempSync(join(workspace, "codey-write-probe-")) : undefined;
		const inside = probeDir && join(probeDir, "inside");
		const gitDirs = strictWritable ? (gitStat?.isDirectory() ? [gitFile] : [privateGitDir, commonGitDir].filter(Boolean)) : [];
		const gitCreates = [...new Set(gitDirs)].map((dir) => join(dir, `codey-write-probe-${randomUUID()}`));
		const gitOpens = gitStat?.isFile() ? [gitFile] : [];
		if (!gitStat && probeDir) gitCreates.push(join(probeDir, ".git"));
		const listener = strictWritable ? createServer((socket) => socket.destroy()) : undefined;
		try {
			let networkPort;
			if (listener) {
				const [port] = await Promise.all([loopbackListener(listener, signal),
					prepareReaper(reaper, hostDir, signal)]);
				networkPort = port;
			}
			const result = await (strictWritable || permissionCeiling === undefined ? execute : executeReadOnly)("ready", {
				hostProbe, ...(strictReadOnly ? { readProbe, writeProbes } : {}),
				...(strictWritable ? { writable: { inside, gitCreates, gitOpens, networkPort } } : {}),
			}, signal);
			if (inside && readFileSync(inside, "utf8") !== "sandbox probe") throw new Error("Workspace write probe had no effect.");
			if (!result.ready) throw new Error("Seatbelt worker did not complete its startup check.");
		} catch (error) {
			if (signal?.aborted) throw error;
			throw new SeatbeltUnavailableError(error.message, { cause: error });
		} finally {
			listener?.close();
			// Only a broken profile could have created any of these unique paths.
			for (const path of [...writeProbes, ...gitCreates]) rmSync(path, { force: true });
			if (probeDir) rmSync(probeDir, { recursive: true, force: true });
		}
		if (strictReadOnly) return { execute: executeReadOnly, close, hostDir };
		if (strictWritable) return { execute, executeReadOnly, close, hostDir };
		return {
			execute: permissionCeiling === "read-only" ? executeReadOnly : execute,
			...(permissionCeiling === undefined ? {} : { executeReadOnly }),
			...(planInspection ? { inspectPlan: (tool, input, remaining, signal) =>
				executeReadOnly("plan-inspect", { tool, input, remaining }, signal) } : {}),
			review: (signal, base, commit) => collectReview(signal, { base, commit }),
			reviewTargets: async (list, signal) => (await collectReview(signal, { list })).targets,
			close, hostDir,
		};
	} catch (error) {
		close();
		const StartupError = error instanceof SeatbeltUnavailableError ? SeatbeltUnavailableError : Error;
		throw new StartupError(`Seatbelt startup failed: ${error.message}`, { cause: error });
	}
}

export function createWorkerScope(reaper, dir) {
	const marker = join(dir, "marker"), control = join(dir, "control");
	for (const path of [marker, control]) writeFileSync(path, "", { mode: 0o600, flag: "wx" });
	return { reaper, marker, control, cleanupFailed: false };
}

export function runSeatbelt({ workspace, node, params, env, policy = profile, name, args, signal, scope }) {
	const input = JSON.stringify({ name, args });
	if (Buffer.byteLength(input) > outputLimit) throw new Error("Tool input exceeds 1 MiB.");
	if (signal?.aborted) throw new Error("Operation cancelled.");
	const scopedParams = scope ? { ...params, SCOPE_MARKER: scope.marker, SCOPE_CONTROL: scope.control } : params;
	const child = spawn(backend, [
		"-f", policy, ...Object.entries(scopedParams).flatMap(([key, value]) => ["-D", `${key}=${value}`]),
		node, "--import", resolver, worker,
	], { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
	return new Promise((resolveResult, reject) => {
		const out = [], err = [];
		let bytes = 0;
		let failure, exited = false, controlTask, finalCleanup;
		let control = scope && (name === "ready" || name === "bash") ? Buffer.alloc(0) : undefined;
		async function reap(keep, action = "reap") {
			for (let attempts = action === "reap" ? 3 : 1; ; --attempts) {
				try {
					await exec(scope.reaper, [scope.marker, scope.control, String(keep), action]);
					return;
				} catch (error) {
					if (attempts === 1) throw error;
				}
			}
		}
		const terminate = (message) => {
			if (failure) return;
			failure = new Error(message);
			if (exited || !child.pid) return;
			if (scope) {
				// The reaper sweeps the whole group and detached descendants on exit.
				child.kill("SIGKILL");
			} else {
				try { process.kill(-child.pid, "SIGKILL"); } catch { /* Process group already exited. */ }
			}
		};
		const handleControl = (chunk) => {
			const data = Buffer.concat([control, chunk]);
			const newline = data.indexOf(10);
			if (newline === -1) {
				control = data;
				return;
			}
			const line = data.toString("utf8", 0, newline);
			control = undefined;
			if (name === "ready" && line === '{"checkScope":true}') {
				controlTask = reap(child.pid, "verify").then(async () => {
					if (args.hostManagedPort !== undefined) await reap(child.pid);
					child.stdin.end();
				}).catch(() => terminate("Seatbelt worker scope verification or startup cleanup failed."));
			} else if (name === "bash" && line === '{"bashExited":true}') {
				// A background job can hold the shell's output pipes open after bash exits.
				controlTask = reap(child.pid).catch(() => terminate("Seatbelt worker process cleanup failed."));
			} else {
				out.push(data);
				return;
			}
			out.push(data.subarray(newline + 1));
		};
		const seconds = ["ready", "acp-skills", "acp-skill", "plan-inspect"].includes(name) ? 15 : name === "review" ? 20 : name === "bash" && Number.isFinite(args.timeout)
			? Math.min(120, Math.max(1, args.timeout))
			: 120;
		const timeout = setTimeout(() => terminate("Seatbelt worker timed out."), seconds * 1000);
		const cancel = () => terminate("Operation cancelled.");
		signal?.addEventListener("abort", cancel, { once: true });
		if (signal?.aborted) cancel();
		for (const [stream, chunks] of [[child.stdout, out], [child.stderr, err]]) {
			stream.on("data", (chunk) => {
				bytes += chunk.length;
				if (bytes > outputLimit) terminate("Seatbelt worker output exceeded 1 MiB.");
				else if (chunks === out && control !== undefined) handleControl(chunk);
				else chunks.push(chunk);
			});
		}
		child.on("error", (error) => { failure ??= error; });
		child.on("exit", () => {
			exited = true;
			if (scope) {
				finalCleanup = Promise.resolve(controlTask).then(() => reap(0)).catch((cause) => {
					scope.cleanupFailed = true;
					failure = new Error(`Seatbelt worker process cleanup failed; retained marker at ${scope.marker}.`, { cause });
					child.stdout.destroy();
					child.stderr.destroy();
				});
			}
		});
		child.stdin.on("error", () => {});
		child.on("close", async (code, exitSignal) => {
			await Promise.all([controlTask, finalCleanup]);
			clearTimeout(timeout);
			signal?.removeEventListener("abort", cancel);
			if (failure) return reject(failure);
			if (code !== 0) {
				const status = exitSignal ? `signal ${exitSignal}` : `status ${code}`;
				const diagnostics = Buffer.concat(err).toString().trim();
				return reject(new Error(`Seatbelt worker exited with ${status}.${diagnostics ? ` ${diagnostics}` : ""}`));
			}
			try {
				const result = JSON.parse(Buffer.concat(out).toString());
				if (result.error) throw new Error(result.error);
				resolveResult(result);
			} catch (error) {
				reject(error);
			}
		});
		if (scope && name === "ready") child.stdin.write(`${input}\n`);
		else child.stdin.end(input);
	});
}
