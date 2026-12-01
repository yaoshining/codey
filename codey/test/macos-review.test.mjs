import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectSandboxReview, reviewGitDirectories } from "../sandbox/macos/review-git.mjs";

test("review collects staged, unstaged and nonignored untracked text through real Git", (t) => {
	const root = mkdtempSync(join(tmpdir(), "codey-review-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(root, "repo");
	const scratch = join(root, "scratch");
	mkdirSync(repo);
	mkdirSync(scratch);
	const git = (...args) => execFileSync("/usr/bin/git", args, {
		cwd: repo, env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
	});
	const put = (path, text) => writeFileSync(join(repo, path), text);
	const collect = () => collectSandboxReview(repo, "/usr/bin/git", scratch);
	git("init", "-qb", "main");
	put("tracked file", "original\n");
	put(".gitignore", "ignored\n");
	git("add", ".");
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial");
	assert.deepEqual(collect(), []);
	put("tracked file", "staged\n");
	git("add", "tracked file");
	put("tracked file", "original\n");
	put("new", "untracked\n");
	put("ignored", "ignored canary\n");
	put(".git/info/exclude", "locally-ignored\n");
	put("locally-ignored", "local canary\n");
	// A benign configured diff helper must not run or affect the review.
	git("config", "diff.external", "/usr/bin/false");
	const index = readFileSync(join(repo, ".git/index"));
	const patches = collect();
	assert.deepEqual(patches.map(({ kind }) => kind), ["Staged changes", "Unstaged changes", "Untracked file"]);
	assert.match(patches[0].patch, /"b\/tracked file"[\s\S]*-original\n\+staged/);
	assert.match(patches[1].patch, /-staged\n\+original/);
	assert.match(patches[2].patch, /\+untracked/);
	assert.equal(JSON.stringify(patches).includes("canary"), false);
	assert.deepEqual(readFileSync(join(repo, ".git/index")), index);

	put(".env", "synthetic marker\n");
	git("add", ".env");
	assert.throws(collect, /protected or unsupported/);
	git("rm", "-fq", ".env");
	put("too-big", "x".repeat(65_537));
	assert.throws(collect, /size limit/);
	rmSync(join(repo, "too-big"));
	symlinkSync(join(root, "fake-host-marker"), join(repo, "link"));
	assert.throws(collect, /without links/);
	rmSync(join(repo, "link"));
	put("text", "-----BEGIN PRIVATE KEY-----\nsynthetic marker\n");
	assert.throws(collect, /private key material/);
});

test("review uses the linked checkout's HEAD and index with the common object store", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "codey-linked-review-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(root, "main checkout");
	const linked = join(root, "linked checkout");
	const scratch = join(root, "scratch");
	mkdirSync(repo);
	mkdirSync(scratch);
	const git = (cwd, ...args) => execFileSync("/usr/bin/git", args, {
		cwd, env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
		encoding: "utf8",
	}).trim();
	git(repo, "init", "-qb", "main");
	git(repo, "config", "user.name", "Fixture");
	git(repo, "config", "user.email", "fixture@example.invalid");
	writeFileSync(join(repo, "tracked"), "base\n");
	git(repo, "add", "tracked");
	git(repo, "commit", "-qm", "initial");
	git(repo, "worktree", "add", "-qb", "task", linked);
	writeFileSync(join(linked, "tracked"), "linked-head\n");
	git(linked, "commit", "-qam", "linked");
	git(repo, "pack-refs", "--all");
	writeFileSync(join(repo, "tracked"), "base-staged\n");
	git(repo, "add", "tracked");
	writeFileSync(join(repo, "base-only"), "base-only\n");
	writeFileSync(join(repo, ".git/info/exclude"), "ignored\n");
	writeFileSync(join(linked, "ignored"), "ignore canary\n");

	const metadata = reviewGitDirectories(linked);
	const review = () => collectSandboxReview(linked, "/usr/bin/git", scratch, metadata);
	assert.deepEqual(review(), []);
	writeFileSync(join(linked, "tracked"), "linked-staged\n");
	git(linked, "add", "tracked");
	writeFileSync(join(linked, "tracked"), "linked-unstaged\n");
	writeFileSync(join(linked, "new"), "linked-untracked\n");
	const baseIndex = readFileSync(join(repo, ".git/index"));
	const linkedIndex = readFileSync(join(metadata.indexDir, "index"));
	const patches = review();
	assert.deepEqual(patches.map(({ kind }) => kind), ["Staged changes", "Unstaged changes", "Untracked file"]);
	assert.match(patches[0].patch, /-linked-head\n\+linked-staged/);
	assert.match(patches[1].patch, /-linked-staged\n\+linked-unstaged/);
	assert.match(patches[2].patch, /\+linked-untracked/);
	assert.doesNotMatch(patches.map(({ patch }) => patch).join("\n"), /base-staged|base-only|ignore canary/);
	assert.deepEqual(readFileSync(join(repo, ".git/index")), baseIndex);
	assert.deepEqual(readFileSync(join(metadata.indexDir, "index")), linkedIndex);

	// A checkout-local pointer must match its registration and the sandbox's exact paths.
	const pointer = join(linked, ".git");
	const original = readFileSync(pointer);
	const second = join(root, "other checkout");
	git(repo, "worktree", "add", "--detach", second);
	const otherPointer = readFileSync(join(second, ".git"));
	writeFileSync(pointer, otherPointer);
	assert.throws(review, /registered linked worktree/);
	assert.throws(() => reviewGitDirectories(linked), /registered linked worktree/);
	writeFileSync(pointer, original);
});
