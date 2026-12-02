// Review a bounded Git patch in a single model request with no callable tools.
import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { getKeybindings, Text } from "@earendil-works/pi-tui";
import { styleReviewMarker } from "../branding.mjs";
import { reviewSystemPrompt } from "../review-prompt.mjs";
import { chooseReviewScope, interactiveReviewOption, isReviewBranchLabel, recentReviewCommits, reviewCommitChoices, reviewTargetLimit } from "../review-picker.mjs";
import { emptyReviewTree, missingReviewCommit, parseReviewArgs, reviewScope, reviewCommitParent } from "../review-target.mjs";

const exec = promisify(execFile);
const reviewEntry = "codey-review";
const limit = 64 * 1024;
const diffOptions = [
	"--no-ext-diff",
	"--no-textconv",
	"--no-color",
	"--ignore-submodules=all",
	"--no-renames",
	"--no-relative",
];

export async function collectDiff(cwd, { base, commit, localOnly }, signal) {
	const settings = ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "protocol.allow=never"];
	const env = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };
	const deadline = Date.now() + 15_000;
	async function git(args, acceptedStatus, directory = cwd) {
		signal.throwIfAborted();
		const timeout = deadline - Date.now();
		if (timeout <= 0) throw new Error("Git took too long to collect the review diff.");
		try {
			const command = exec("git", [...settings, ...args], {
				cwd: directory,
				env,
				encoding: "utf8",
				maxBuffer: limit,
				timeout,
				signal,
			});
			command.child.stdin.end();
			return (await command).stdout;
		} catch (error) {
			if (acceptedStatus !== undefined && error.code === acceptedStatus) return error.stdout;
			if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
				throw new Error("The Git diff exceeds the 64 KiB review limit.");
			}
			throw new Error(error.stderr?.trim() || error.message);
		}
	}

	if (commit) {
		const gitDir = (await git(["rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/, "");
		settings.push("--no-replace-objects", `--git-dir=${gitDir}`, "--bare");
		env.GIT_ATTR_SOURCE = commit;
		env.GIT_ALLOW_PROTOCOL = "";
		const type = (await git(["cat-file", "-t", commit], 128, gitDir)).trim();
		if (type !== "commit") throw new Error(missingReviewCommit);
		const parent = reviewCommitParent(await git(["cat-file", "commit", commit], undefined, gitDir));
		const before = parent ? `${parent}^{tree}` : emptyReviewTree;
		const after = `${commit}^{tree}`;
		const patch = await git(["diff-tree", "--no-commit-id", "-r", "-p", ...diffOptions, before, after, "--"], undefined, gitDir);
		return { patches: patch ? [{ kind: "Changes introduced by commit", patch }] : [], skipped: 0 };
	}

	if (base) {
		const refs = [`refs/heads/${base}`, ...(localOnly ? [] : [`refs/remotes/${base}`])];
		let ref;
		for (const name of refs) {
			if ((await git(["show-ref", "--verify", "--hash", name], 128)).trim()) {
				ref = name;
				break;
			}
		}
		if (!ref) throw new Error(`No ${localOnly ? "local" : "local or remote-tracking"} branch named "${base}".`);
		const ancestor = (await git(["merge-base", ref, "HEAD"])).trim();
		// Keep Git out of the worktree and use an empty index even for attribute lookup.
		const gitDir = (await git(["rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/, "");
		settings.push(`--git-dir=${gitDir}`, "--bare");
		env.GIT_INDEX_FILE = "/dev/null";
		env.GIT_ATTR_SOURCE = "HEAD";
		const patch = await git(["diff", ...diffOptions, ancestor, "HEAD", "--"], undefined, gitDir);
		return { patches: patch ? [{ kind: "Committed changes since merge base", patch }] : [], skipped: 0 };
	}

	const root = (await git(["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
	// Git can invoke a configured clean filter while comparing the worktree to the index.
	const filters = await git(
		["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"],
		1,
	);
	const drivers = new Set(
		filters
			.split("\0")
			.filter(Boolean)
			.map((key) => key.slice(0, key.lastIndexOf("."))),
	);
	for (const driver of drivers) {
		settings.push("-c", `${driver}.clean=`, "-c", `${driver}.process=`, "-c", `${driver}.required=false`);
	}

	const staged = await git(["diff", "--cached", ...diffOptions, "--"]);
	const unstaged = await git(["diff", ...diffOptions, "--"]);
	const patches = [];
	let bytes = 0;
	function add(kind, patch) {
		if (!patch) return;
		bytes += Buffer.byteLength(patch);
		if (bytes > limit) throw new Error("The Git diff exceeds the 64 KiB review limit. Review a smaller change.");
		patches.push({ kind, patch });
	}
	add("Staged changes", staged);
	add("Unstaged changes", unstaged);
	const untracked = (await git(["ls-files", "--full-name", "-z", "--others", "--exclude-standard", "--", ":/"]))
		.split("\0")
		.filter(Boolean);
	if (untracked.length > 100) throw new Error("More than 100 untracked files. Review a smaller change.");
	let skipped = 0;
	for (const path of untracked) {
		const file = join(root, path);
		const stat = lstatSync(file);
		if (!stat.isFile()) {
			skipped++;
			continue;
		}
		if (stat.size > limit) throw new Error("An untracked file exceeds the 64 KiB review limit.");
		add(
			`Untracked file: ${path}`,
			await git(["diff", "--no-index", ...diffOptions, "--", "/dev/null", `./${path}`], 1, root),
		);
	}
	return { patches, skipped };
}

async function reviewTargets(cwd, kind, signal) {
	const args = kind === "branch"
		? ["for-each-ref", `--count=${reviewTargetLimit}`, "--format=%(refname:lstrip=2)", "refs/heads/"]
		: recentReviewCommits;
	const command = exec("git", ["--no-pager", "--no-optional-locks", "--no-replace-objects", "-c", "protocol.allow=never", ...args], {
		cwd, signal, encoding: "utf8", maxBuffer: limit, timeout: 10_000,
		env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" },
	});
	command.child.stdin.end();
	const { stdout } = await command;
	return kind === "branch"
		? stdout.split(/\r?\n/).filter(isReviewBranchLabel).map((value) => ({ value, label: value }))
		: reviewCommitChoices(stdout);
}

export default function review(pi) {
	let reviewController;
	// Custom entries render in the transcript and stay outside the model projection.
	pi.registerEntryRenderer(reviewEntry, (entry, _options, theme) => {
		if (typeof entry.data?.text !== "string") return;
		const text = stripVTControlCharacters(entry.data.text);
		return new Text(entry.data.phase === "report" ? text : styleReviewMarker(text, theme), 1, 1);
	});
	pi.on("session_shutdown", () => reviewController?.abort());
	// If a client forwards a literal review command as ordinary input, keep it out of the tool-enabled turn.
	pi.on("input", (event, ctx) => {
		if (!/^\/review(?:\s|$)/.test(event.text.trim())) return;
		ctx.ui.notify("Submit /review [base-branch] as a slash command.", "warning");
		return { action: "handled" };
	});
	pi.registerCommand("review", {
		description: "Review code. --interactive opens the terminal scope menu; --commit selects one commit.",
		handler: async (args, ctx) => {
			if (reviewController || !ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("Wait for the current operation before starting a review.", "warning");
				return;
			}
			const interactive = ctx.mode === "tui" && args.trim() === interactiveReviewOption;
			let target;
			try {
				if (!interactive) target = parseReviewArgs(args, { allowCommit: ctx.mode === "tui" });
			} catch (error) {
				ctx.ui.notify(error.message, "warning");
				return;
			}
			const controller = new AbortController();
			reviewController = controller;
			let started = false;
			function publish(phase, text) {
				const message = stripVTControlCharacters(text);
				// T3's Pi RPC adapter displays notify events.
				if (ctx.mode === "rpc") ctx.ui.notify(message, "info");
				else pi.appendEntry(reviewEntry, { phase, text: message });
			}
			let stopListening;
			try {
				if (ctx.mode === "tui") {
					const keybindings = getKeybindings();
					stopListening = ctx.ui.onTerminalInput((input) => {
						if (!keybindings.matches(input, "app.interrupt")) return;
						controller.abort();
						return { consume: true };
					});
					if (interactive) {
						const options = { signal: controller.signal };
						target = await chooseReviewScope({
							select: (title, choices) => ctx.ui.select(title, choices, options),
							input: (title) => ctx.ui.input(title, undefined, options),
							targets: (kind, signal) => reviewTargets(ctx.cwd, kind, signal),
						}, controller.signal);
						if (!target) return;
					}
					const interrupt = keybindings.getKeys("app.interrupt").join("/");
					ctx.ui.setStatus(reviewEntry, interrupt ? `Reviewing (${interrupt} to cancel)` : "Reviewing");
				}
				started = true;
				publish("started", `>> Code review started: ${reviewScope(target.base, target.commit)} <<`);
				const { patches, skipped } = await collectDiff(ctx.cwd, target, controller.signal);
				const scopeNote = skipped ? `\nSkipped ${skipped} non-regular untracked file(s).` : "";
				if (!patches.length) {
					publish("report", `No changes to review.${scopeNote}`);
					return;
				}
				if (process.env.PI_OFFLINE && /^(1|true|yes)$/i.test(process.env.PI_OFFLINE)) {
					throw new Error("Offline mode is enabled. A review needs the selected model.");
				}
				if (!ctx.model) throw new Error("Select a model before running /review.");
				const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
				const response = await ctx.modelRegistry.complete(
					ctx.model,
					{
						systemPrompt: reviewSystemPrompt,
						messages: [{ role: "user", content: JSON.stringify(patches), timestamp: Date.now() }],
						tools: [],
					},
					{ maxTokens: 4096, cacheRetention: "none", signal },
				);
				signal.throwIfAborted();
				if (response.stopReason === "error" || response.stopReason === "aborted") {
					throw new Error(response.errorMessage || "Model request failed.");
				}
				const content = response.content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("\n")
					.trim();
				const incomplete = response.stopReason === "length" ? "\nThe model reached its output limit." : "";
				publish("report", `${content || "The model returned no review text."}${incomplete}${scopeNote}`);
			} catch (error) {
				if (!started) {
					if (!controller.signal.aborted) ctx.ui.notify(error.message, "warning");
					return;
				}
				publish(
					"report",
					controller.signal.aborted
						? "Code review canceled."
						: `Review could not finish: ${error instanceof Error ? error.message : String(error)}`,
				);
			} finally {
				reviewController = undefined;
				if (stopListening) {
					stopListening();
					ctx.ui.setStatus(reviewEntry, undefined);
				}
				if (started) publish("finished", "<< Code review finished >>");
			}
		},
	});
}
