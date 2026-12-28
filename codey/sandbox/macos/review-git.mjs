// Collect bounded Git patches inside the review-only Seatbelt worker.
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, opendirSync, openSync, readSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { TextDecoder } from "node:util";
import { emptyReviewTree, missingReviewCommit, reviewCommitParent, validateReviewCommitSha } from "../../review-target.mjs";
import { recentReviewCommits, reviewCommitChoices, reviewTargetLimit } from "../../review-picker.mjs";

// Keep the existing worker's 1 MiB output boundary, including JSON escaping.
const patchLimit = 1024 * 1024;
const metadataLimit = 64 * 1024;
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const protectedPart = /^(?:\.git(?:-credentials)?|\.env(?:\..*|rc)?|\.ssh|\.aws|\.gnupg|\.codey|\.pi|\.kube|\.docker|\.netrc|\.npmrc|.*\.(?:pem|key|p12)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|auth\.json|credentials(?:\.json)?)$/i;
const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const oid = /^[0-9a-f]{40}$/;
export const unsupportedReviewCheckout = "Review requires a local Git checkout or a registered linked worktree.";
export const invalidReviewBranch = "Use /review [local-branch] with a local branch name.";
export const missingReviewBranch = "The requested local base branch does not exist.";
export const missingReviewAncestor = "Could not find a local merge base. The commit history may be incomplete or unrelated.";

export function isLocalReviewBranch(value) {
	return typeof value === "string" && value.length <= 255 && /^[A-Za-z0-9._/-]+$/.test(value) &&
		value !== "HEAD" && !value.startsWith("-") && !value.startsWith("refs/") &&
		!value.includes("..") && !value.endsWith(".") &&
		value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"));
}

function boundedFile(root, path, max, { optional = false, hardLinks = false, copyTo } = {}) {
	const parts = path.split("/");
	let file = root;
	for (const part of parts.slice(0, -1)) {
		file = join(file, part);
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (!stat && optional) return;
		if (!stat?.isDirectory()) throw new Error("Review does not follow symlinks or non-directory paths.");
	}
	file = join(file, parts.at(-1));
	const stat = lstatSync(file, { throwIfNoEntry: false });
	if (!stat && optional) return;
	if (!stat?.isFile() || (!hardLinks && stat.nlink !== 1)) throw new Error("Review accepts only regular files without links.");
	if (stat.size > max) throw new Error("A file exceeds the review size limit.");
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = fstatSync(fd);
		if (stat.dev !== opened.dev || stat.ino !== opened.ino || (!hardLinks && opened.nlink !== 1)) {
			throw new Error("A file changed during review. Try again.");
		}
		const buffer = Buffer.alloc(opened.size > max ? 0 : opened.size + 1);
		if (!buffer.length || readSync(fd, buffer) !== opened.size) throw new Error("A file changed during review. Try again.");
		const contents = buffer.subarray(0, opened.size);
		if (copyTo) {
			writeFileSync(copyTo, contents);
			// Git uses the index timestamp to detect same-tick changes in the checkout.
			utimesSync(copyTo, opened.atimeMs / 1000, opened.mtimeMs / 1000);
		}
		return contents;
	} finally {
		closeSync(fd);
	}
}

function textBlob(buffer) {
	if (!buffer) return;
	const text = decode.decode(buffer);
	if (text.includes("\0")) throw new Error("Review supports UTF-8 text changes only.");
	if (privateKey.test(text)) throw new Error("Review refused file content that contains private key material.");
	return text;
}

function rawChanges(raw, kind) {
	const fields = raw.split("\0");
	fields.pop();
	const changes = [];
	for (let i = 0; i < fields.length; i += 2) {
		const match = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) [AMDT]$/.exec(fields[i]);
		if (!match || !fields[i + 1]) throw new Error("Review does not support unmerged or special Git entries.");
		const [, beforeMode, afterMode, before, after] = match;
		if (![beforeMode, afterMode].every((mode) => /^(?:000000|100644|100755)$/.test(mode))) {
			throw new Error("Review does not follow symlinks or review submodule changes.");
		}
		changes.push({ kind, path: fields[i + 1], beforeMode, afterMode, before, after });
	}
	return changes;
}

function validatePaths(changes) {
	for (const { path } of changes) {
		const parts = path.split("/");
		if (/[\p{Cc}\p{Cf}]/u.test(path) || parts.some((part) => !part || part === "." || part === ".." || protectedPart.test(part))) {
			throw new Error("Review refused a protected or unsupported file path.");
		}
	}
}

// Resolve only standard linked-worktree registration. The caller binds this
// pair to Seatbelt, and the worker verifies the same pair before reading data.
export function reviewGitDirectories(workspace, expected) {
	const pointer = join(workspace, ".git");
	const stat = lstatSync(pointer, { throwIfNoEntry: false });
	const unsupported = () => new Error(unsupportedReviewCheckout);
	if (stat?.isDirectory()) {
		if (expected && (expected.indexDir !== pointer || expected.commonDir !== pointer)) throw unsupported();
		return { indexDir: pointer, commonDir: pointer };
	}
	if (!stat?.isFile()) throw unsupported();

	const target = /^gitdir: ([^\p{Cc}\p{Cf}]+)\r?\n?$/u.exec(
		decode.decode(boundedFile(workspace, ".git", 4096)),
	)?.[1];
	if (!target) throw unsupported();
	const indexDir = resolve(workspace, target);
	const registrations = dirname(indexDir);
	const commonDir = dirname(registrations);
	if (basename(registrations) !== "worktrees" || basename(commonDir) !== ".git" ||
		commonDir === workspace || commonDir.startsWith(`${workspace}/`) ||
		(expected && (expected.indexDir !== indexDir || expected.commonDir !== commonDir))) throw unsupported();
	if (!lstatSync(indexDir, { throwIfNoEntry: false })?.isDirectory() || realpathSync(indexDir) !== indexDir) {
		throw unsupported();
	}
	const common = decode.decode(boundedFile(indexDir, "commondir", 4096)).replace(/\r?\n$/, "");
	const backlink = decode.decode(boundedFile(indexDir, "gitdir", 4096)).replace(/\r?\n$/, "");
	if (common !== "../.." || !backlink || /[\p{Cc}\p{Cf}]/u.test(backlink) ||
		resolve(indexDir, backlink) !== pointer) throw unsupported();
	return { indexDir, commonDir };
}

function localBranchChoices(commonDir) {
	const branches = new Set();
	let remaining = 512;
	function looseBranches(prefix) {
		const path = join(commonDir, "refs", "heads", prefix);
		if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
		const directory = opendirSync(path);
		try {
			for (let entry; remaining > 0 && branches.size < reviewTargetLimit && (entry = directory.readSync());) {
				remaining--;
				const value = prefix + entry.name;
				if (!isLocalReviewBranch(value)) continue;
				if (entry.isDirectory()) looseBranches(`${value}/`);
				else if (entry.isFile()) branches.add(value);
			}
		} finally {
			directory.closeSync();
		}
	}
	looseBranches("");
	if (branches.size < reviewTargetLimit) {
		const packed = boundedFile(commonDir, "packed-refs", 1024 * 1024, { optional: true, hardLinks: true });
		for (const line of packed ? decode.decode(packed).split("\n") : []) {
			const match = /^[a-f0-9]{40} refs\/heads\/(.+)$/.exec(line);
			if (match && isLocalReviewBranch(match[1])) branches.add(match[1]);
			if (branches.size >= reviewTargetLimit) break;
		}
	}
	return [...branches].sort().map((value) => ({ value, label: value }));
}

export function collectSandboxReview(workspace, git, tempRoot, expected, base, commit, list) {
	if (list !== undefined && list !== "branch" && list !== "commit") throw new Error("Unknown review target list.");
	const committed = base !== undefined || commit !== undefined || list === "commit";
	if (commit !== undefined) validateReviewCommitSha(commit);
	if (base !== undefined && (commit !== undefined || !isLocalReviewBranch(base))) throw new Error(invalidReviewBranch);
	const { indexDir, commonDir } = reviewGitDirectories(workspace, expected);
	if (list === "branch") return localBranchChoices(commonDir);
	if (!lstatSync(join(commonDir, "objects"), { throwIfNoEntry: false })?.isDirectory()) {
		throw new Error("Review requires a local Git object database.");
	}
	const objectInfo = lstatSync(join(commonDir, "objects", "info"), { throwIfNoEntry: false });
	if ((objectInfo && !objectInfo.isDirectory()) || ["alternates", "http-alternates"].some((file) =>
		lstatSync(join(commonDir, "objects", "info", file), { throwIfNoEntry: false }))) {
		throw new Error("Review does not read alternate Git object databases.");
	}
	const temp = mkdtempSync(join(tempRoot, "review-"));
	const shadow = join(temp, "git");
	try {
		mkdirSync(join(shadow, "refs", "heads"), { recursive: true });
		mkdirSync(join(shadow, "objects"));
		const head = commit ?? decode.decode(boundedFile(indexDir, "HEAD", 4096)).trimEnd();
		const branch = /^ref: (refs\/heads\/[A-Za-z0-9._/-]+)$/.exec(head)?.[1];
		if (!oid.test(head) && (!branch || branch.split("/").some((part) => !part || part.startsWith(".")))) {
			throw new Error("Review requires a standard local SHA-1 Git checkout.");
		}
		function branchCommit(ref) {
			const loose = boundedFile(commonDir, ref, 4096, { optional: true, hardLinks: true });
			const packed = loose ? undefined : boundedFile(commonDir, "packed-refs", 1024 * 1024, { optional: true, hardLinks: true });
			const commit = loose ? decode.decode(loose).trimEnd() : packed && decode.decode(packed).split("\n")
				.find((line) => line.endsWith(` ${ref}`))?.split(" ")[0];
			if (commit !== undefined && !oid.test(commit)) throw new Error("Review could not resolve a local SHA-1 branch.");
			return commit;
		}
		const headCommit = branch ? branchCommit(branch) : head;
		if (committed && !headCommit) throw new Error(missingReviewAncestor);
		writeFileSync(join(shadow, "HEAD"), `${committed ? headCommit : head}\n`);
		if (!committed) {
			if (branch && headCommit) {
				const ref = join(shadow, branch);
				mkdirSync(dirname(ref), { recursive: true });
				writeFileSync(ref, `${headCommit}\n`);
			}
			const exclude = boundedFile(commonDir, "info/exclude", metadataLimit, { optional: true });
			if (exclude) {
				mkdirSync(join(shadow, "info"));
				writeFileSync(join(shadow, "info/exclude"), exclude);
			}
		}
		const env = {
			HOME: process.env.HOME, TMPDIR: temp, PATH: "/usr/bin:/bin", LANG: "C",
			GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
			GIT_INDEX_FILE: join(!committed && indexDir === commonDir ? indexDir : shadow, "index"),
			GIT_OBJECT_DIRECTORY: join(commonDir, "objects"), GIT_ATTR_NOSYSTEM: "1",
			GIT_NO_REPLACE_OBJECTS: "1",
		};
		const deadline = Date.now() + 15_000;
		function run(args, { diff = false, mergeBase = false, missingObject = false, maxBuffer = metadataLimit } = {}) {
			const timeout = deadline - Date.now();
			if (timeout <= 0) throw new Error("Git took too long to collect the review.");
			const cwd = committed || diff ? temp : workspace;
			const result = spawnSync(git, [
				"--no-pager", "--no-optional-locks", `--git-dir=${shadow}`, `--work-tree=${cwd}`,
				"-c", "core.fsmonitor=false", "-c", "protocol.allow=never", ...args,
			], { cwd, env, timeout, maxBuffer, stdio: ["ignore", "pipe", "pipe"] });
			if (missingObject && !result.error && result.status === 128) return Buffer.alloc(0);
			if (result.error?.code === "ENOBUFS") throw new Error("Git output exceeds the review collection limit.");
			if (mergeBase && !result.error && result.status === 1 && !result.stderr?.length) throw new Error(missingReviewAncestor);
			if (result.error || result.stderr?.length || (result.status !== 0 && !(diff && result.status === 1))) {
				throw new Error("Git could not collect changes within the review boundary.");
			}
			return result.stdout;
		}
		if (list === "commit") return reviewCommitChoices(decode.decode(run(recentReviewCommits)));
		const raw = ["--raw", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", "--"];
		function currentChanges() {
			// Check the index itself before Git parses it. Git never reads the user's local config.
			const indexLimit = 32 * 1024 * 1024;
			if (indexDir === commonDir) {
				const index = lstatSync(join(indexDir, "index"), { throwIfNoEntry: false });
				if (index && (!index.isFile() || index.nlink !== 1 || index.size > indexLimit)) {
					throw new Error("Review requires a regular Git index no larger than 32 MiB.");
				}
			} else {
				// Bind Git to the checked index bytes even if another process replaces the registration's index.
				boundedFile(indexDir, "index", indexLimit, { copyTo: env.GIT_INDEX_FILE });
			}
			const staged = rawChanges(decode.decode(run(["diff", "--cached", "--ignore-submodules=dirty", ...raw])), "Staged changes");
			// Refuse protected staged entries before inspecting the live worktree.
			validatePaths(staged);
			const unstaged = rawChanges(decode.decode(run(["diff-files", "--ignore-submodules=all", ...raw])), "Unstaged changes");
			const untracked = decode.decode(run(["ls-files", "-z", "--others", "--exclude-standard", "--"])).split("\0").filter(Boolean)
				.map((path) => ({ kind: "Untracked file", path, afterMode: "100644" }));
			return [...staged, ...unstaged, ...untracked];
		}

		function committedChanges() {
			const ref = `refs/heads/${base}`;
			const baseCommit = ref === branch ? headCommit : branchCommit(ref);
			if (!baseCommit) throw new Error(missingReviewBranch);
			const ancestor = decode.decode(run(["merge-base", baseCommit, headCommit], { mergeBase: true })).trim();
			if (!oid.test(ancestor)) throw new Error(missingReviewAncestor);
			const output = run(["diff-tree", "-r", "--no-commit-id", "--ignore-submodules=all", ancestor, headCommit, ...raw]);
			return rawChanges(decode.decode(output), "Committed changes since merge base");
		}
		function singleCommitChanges() {
			const type = decode.decode(run(["cat-file", "-t", commit], { missingObject: true })).trim();
			if (type !== "commit") throw new Error(missingReviewCommit);
			const parent = reviewCommitParent(decode.decode(run(["cat-file", "commit", commit])));
			const before = parent ? `${parent}^{tree}` : emptyReviewTree;
			const after = `${commit}^{tree}`;
			const output = run(["diff-tree", "-r", "--no-commit-id", "--ignore-submodules=all", before, after, ...raw]);
			return rawChanges(decode.decode(output), "Changes introduced by commit");
		}
		const changes = commit !== undefined ? singleCommitChanges() : committed ? committedChanges() : currentChanges();
		if (changes.length > 100) throw new Error("More than 100 changes. Review a smaller set of files.");
		validatePaths(changes);

		function blob(hash, mode) {
			if (!hash || mode === "000000") return;
			if (Number(run(["cat-file", "-s", hash]).toString()) > patchLimit) throw new Error("A Git blob exceeds the 1 MiB review collection limit.");
			return textBlob(run(["cat-file", "blob", hash], { maxBuffer: patchLimit }));
		}
		const patches = [];
		let size = Buffer.byteLength('{"patches":[]}\n');
		for (const { kind, path, before, after, beforeMode, afterMode } of changes) {
			const oldText = blob(before, beforeMode);
			const newText = committed || kind === "Staged changes" ? blob(after, afterMode)
				: afterMode === "000000" ? undefined : textBlob(boundedFile(workspace, path, patchLimit));
			const newMode = afterMode === "000000" ? undefined : afterMode;
			const oldMode = beforeMode === "000000" ? undefined : beforeMode;
			if (oldText === newText && oldMode === newMode) continue;
			const left = oldText === undefined ? "/dev/null" : "before";
			const right = newText === undefined ? "/dev/null" : "after";
			if (oldText !== undefined) writeFileSync(join(temp, left), oldText);
			if (newText !== undefined) writeFileSync(join(temp, right), newText);
			const diff = decode.decode(run(["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--", left, right], { diff: true, maxBuffer: patchLimit }));
			const hunk = diff.indexOf("\n@@ ");
			const labels = [oldMode ? JSON.stringify(`a/${path}`) : "/dev/null", newMode ? JSON.stringify(`b/${path}`) : "/dev/null"];
			const modeChange = oldMode === newMode ? "" : `\nFile mode: ${oldMode ?? "absent"} -> ${newMode ?? "absent"}`;
			const patch = `--- ${labels[0]}\n+++ ${labels[1]}${modeChange}${hunk < 0 ? "" : diff.slice(hunk)}`;
			const entry = { kind, patch };
			size += Buffer.byteLength(JSON.stringify(entry)) + (patches.length ? 1 : 0);
			if (size > patchLimit) throw new Error("The Git patches exceed the 1 MiB review worker limit.");
			patches.push(entry);
		}
		return patches;
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}
