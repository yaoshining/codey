// Checks the Codey entry and installer without contacting model providers.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { codeyVersion } from "../version.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const wrapper = join(repository, "codey/bin/codey");
const installer = join(repository, "codey/install.sh");
const revision = "0123456789abcdef0123456789abcdef01234567";

function fixture(t) {
	const directory = mkdtempSync(join(realpathSync(tmpdir()), "codey-cli-test-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const source = join(directory, "source checkout ' #?%");
	const bin = join(source, "codey/bin");
	const agent = join(source, "packages/coding-agent/src");
	const cwd = join(directory, "project with spaces");
	mkdirSync(bin, { recursive: true });
	mkdirSync(join(agent, "experimental"), { recursive: true });
	mkdirSync(cwd);
	copyFileSync(wrapper, join(bin, "codey"));
	chmodSync(join(bin, "codey"), 0o755);
	symlinkSync("codey", join(bin, "codey-t3"));
	copyFileSync(join(repository, "codey/version.mjs"), join(source, "codey/version.mjs"));
	copyFileSync(join(repository, "pi-test.sh"), join(source, "pi-test.sh"));
	chmodSync(join(source, "pi-test.sh"), 0o755);
	copyFileSync(join(repository, "codey/smoke.mjs"), join(source, "codey/smoke.mjs"));
	writeFileSync(join(source, "packages/coding-agent/package.json"), '{"type":"module","version":"1.6.0"}\n');
	writeFileSync(
		join(source, "codey/hydrate-model-data.mjs"),
		`import { writeFileSync } from "node:fs";
if (process.env.CODEY_TEST_HYDRATE_FAIL === "1") {
	console.log("fixture hydration stdout diagnostic");
	console.error("fixture hydration stderr diagnostic");
	process.exitCode = 42;
} else {
	writeFileSync(new URL("../hydrated", import.meta.url), "fixture hydrated\\n");
	console.log("Prepared Pi model metadata fixture");
}
`,
	);
	writeFileSync(join(agent, "experimental/source-resolver.ts"), "// The test CLI needs no source aliases.\n");
	writeFileSync(
		join(source, "codey/cli.mjs"),
		`import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
if (process.argv.includes("--pi-version") || (process.argv.includes("--version") && process.argv[1].endsWith("/cli.ts"))) {
	console.log("1.6.0");
	process.exit(0);
}
if (process.argv.includes("--version") || process.argv.includes("--codey-version")) {
	console.log(${JSON.stringify(codeyVersion)});
	process.exit(0);
}
if (process.argv.includes("rpc")) {
	const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
	const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	let input = "";
	for await (const chunk of process.stdin) input += chunk;
	for (const line of input.trim().split("\\n")) {
		const request = JSON.parse(line);
		const data = request.type === "get_state"
			? { model: { provider: settings.defaultProvider, id: settings.defaultModel } }
			: { messages: [] };
		console.log(JSON.stringify({ id: request.id, success: true, data }));
	}
	process.exit(0);
}
if (process.env.CODEY_TEST_WAIT === "1") {
	console.log(JSON.stringify({ pid: process.pid }));
	setInterval(() => {}, 1000);
} else {
	let input = "";
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) input += chunk;
	process.stdout.write(JSON.stringify({
		args: process.argv.slice(2), cwd: process.cwd(), input,
		environment: process.env.CODEY_TEST_VALUE, pid: process.pid,
	}));
	process.stderr.write("fixture stderr\\n");
	process.exitCode = Number(process.env.CODEY_TEST_EXIT ?? 0);
}
`,
	);
	copyFileSync(join(source, "codey/cli.mjs"), join(agent, "cli.ts"));
	return { directory, source, cwd, entry: join(bin, "codey") };
}

function installFixture(t, shell = "/bin/zsh") {
	const fixturePaths = fixture(t);
	const { directory, source } = fixturePaths;
	const home = join(directory, "home ' #?%");
	const fakebin = join(directory, "fake tools");
	const log = join(directory, "commands.jsonl");
	const installDir = join(home, ".local/share/codey");
	const binDir = join(home, ".local/bin");
	const zshDir = join(home, "zsh config ' #?%");
	mkdirSync(fakebin);
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(binDir, "pi"), "existing Pi executable\n");
	writeFileSync(
		join(fakebin, "git"),
		`#!${process.execPath}
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const original = process.argv.slice(2);
appendFileSync(process.env.CODEY_TEST_LOG, JSON.stringify({ command: "git", args: original }) + "\\n");
const args = [...original];
let cwd = process.cwd();
if (args[0] === "-C") { args.shift(); cwd = args.shift(); }
const command = args.shift();
if (command === "get-tar-commit-id") {
	const result = spawnSync("git", original, {
		env: { ...process.env, PATH: process.env.CODEY_TEST_REAL_PATH },
		stdio: "inherit",
	});
	if (result.error) throw result.error;
	process.exitCode = result.status ?? 9;
} else if (command === "init") {
	mkdirSync(join(args.at(-1), ".git"), { recursive: true });
} else if (command === "fetch") {
	writeFileSync(join(cwd, ".git/fetched"), args.at(-1));
} else if (command === "checkout") {
	cpSync(process.env.CODEY_TEST_SOURCE, cwd, { recursive: true });
	writeFileSync(join(cwd, ".git/head"), readFileSync(join(cwd, ".git/fetched")));
} else if (command === "rev-parse" && args[0] === "HEAD") {
	process.stdout.write(readFileSync(join(cwd, ".git/head")));
} else {
	console.error("Unexpected git command", original);
	process.exitCode = 9;
}
`,
	);
	writeFileSync(
		join(fakebin, "npm"),
		`#!${process.execPath}
import { appendFileSync, mkdirSync } from "node:fs";
appendFileSync(process.env.CODEY_TEST_LOG, JSON.stringify({ command: "npm", args: process.argv.slice(2) }) + "\\n");
if (process.env.CODEY_TEST_NPM_FAIL === "1") process.exit(43);
console.error("npm warn fixture dependency warning");
mkdirSync("node_modules", { recursive: true });
`,
	);
	writeFileSync(
		join(fakebin, "curl"),
		`#!${process.execPath}
import { appendFileSync, copyFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.CODEY_TEST_LOG, JSON.stringify({ command: "curl", args }) + "\\n");
copyFileSync(process.env.CODEY_TEST_ARCHIVE, args.at(-1));
`,
		{ mode: 0o755 },
	);
	chmodSync(join(fakebin, "git"), 0o755);
	chmodSync(join(fakebin, "npm"), 0o755);
	const environment = {
		...process.env,
		HOME: home,
		SHELL: shell,
		ZDOTDIR: zshDir,
		PATH: `${fakebin}:${process.env.PATH}`,
		CODEY_INSTALL_DIR: installDir,
		CODEY_BIN_DIR: binDir,
		CODEY_SOURCE_ARCHIVE: "0",
		CODEY_SOURCE_ARCHIVE_FILE: "",
		CODEY_TEST_LOG: log,
		CODEY_TEST_REAL_PATH: process.env.PATH,
		CODEY_TEST_SOURCE: source,
	};
	const run = (sha = revision, overrides = {}) =>
		spawnSync("bash", [installer, sha], {
			cwd: fixturePaths.cwd,
			env: { ...environment, ...overrides },
			encoding: "utf8",
		});
	const commands = () =>
		existsSync(log)
			? readFileSync(log, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
			: [];
	return { ...fixturePaths, home, installDir, binDir, zshDir, environment, run, commands };
}

function createSourceArchive(source, archive) {
	const git = (...args) => {
		const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
			cwd: source,
			encoding: "utf8",
		});
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	git("init", "--quiet", "--object-format=sha1");
	git("add", "--", "codey", "packages", "pi-test.sh");
	git("-c", "user.name=Codey Test", "-c", "user.email=codey@example.invalid", "-c", "commit.gpgsign=false",
		"commit", "--quiet", "-m", "Archive installer fixture");
	const sha = git("rev-parse", "HEAD");
	git("archive", "--format=tar.gz", "--prefix=codey-fixture/", "--output", archive, sha);
	return sha;
}

test("entry forwards arguments, cwd, environment, stdin and output unchanged", (t) => {
	const { entry, cwd } = fixture(t);
	const args = ["--no-env", "--", "", "two words", "quote'\"", "#?%", "$(literal)", "line\nbreak"];
	const result = spawnSync(entry, args, {
		cwd,
		env: { ...process.env, CODEY_TEST_VALUE: "value with spaces", PI_OFFLINE: "1" },
		input: "input\nwith unicode: 世宁\n",
		encoding: "utf8",
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stderr, "fixture stderr\n");
	const output = JSON.parse(result.stdout);
	assert.deepEqual(output.args, args);
	assert.equal(output.cwd, cwd);
	assert.equal(output.environment, "value with spaces");
	assert.equal(output.input, "input\nwith unicode: 世宁\n");
});

test("entry resolves relative and absolute symlink chains in special-character paths", (t) => {
	const { directory, entry, cwd } = fixture(t);
	const links = join(directory, "links ' #?%");
	mkdirSync(links);
	symlinkSync(entry, join(links, "absolute target"));
	symlinkSync("absolute target", join(links, "codey"));
	const result = spawnSync(join(links, "codey"), ["--version"], { cwd, encoding: "utf8" });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, `${codeyVersion}\n`);
});

test("entry preserves upstream nonzero exit status", (t) => {
	const { entry, cwd } = fixture(t);
	const result = spawnSync(entry, ["--unknown"], {
		cwd,
		env: { ...process.env, CODEY_TEST_EXIT: "27" },
		input: "",
		encoding: "utf8",
	});
	assert.ifError(result.error);
	assert.equal(result.status, 27);
	assert.equal(result.stderr, "fixture stderr\n");
	assert.deepEqual(JSON.parse(result.stdout).args, ["--unknown"]);
});

test("entry execs the CLI and delivers SIGTERM to the same process", { timeout: 10_000 }, async (t) => {
	const { entry, cwd } = fixture(t);
	const child = spawn(entry, [], {
		cwd,
		env: { ...process.env, CODEY_TEST_WAIT: "1" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	t.after(() => child.kill("SIGKILL"));
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const exited = new Promise((resolveExit, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => resolveExit({ code, signal }));
	});
	const ready = new Promise((resolveReady, reject) => {
		let output = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			output += chunk;
			if (output.includes("\n")) resolveReady(JSON.parse(output.split("\n")[0]));
		});
		child.once("error", reject);
		child.once("exit", () => reject(new Error(`CLI exited before readiness: ${stderr}`)));
	});
	const state = await ready;
	assert.equal(state.pid, child.pid);
	assert.equal(child.kill("SIGTERM"), true);
	assert.deepEqual(await exited, { code: null, signal: "SIGTERM" });
});

test("installer fetches the pinned revision, installs without lifecycle scripts and exposes codey", (t) => {
	const { run, commands, installDir, binDir, zshDir, environment, cwd } = installFixture(t);
	const result = run();
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Installed Codey/);
	assert.doesNotMatch(result.stdout + result.stderr, /Prepared Pi model metadata|installation check passed|SHA256/);
	assert.match(result.stderr, /npm warn fixture dependency warning/);
	assert.equal(readlinkSync(join(binDir, "codey")), join(installDir, revision, "codey/bin/codey"));
	assert.equal(readlinkSync(join(binDir, "codey-t3")), "codey");
	const t3Probe = spawnSync(join(binDir, "codey-t3"), ["--version"], { cwd, env: environment, encoding: "utf8" });
	assert.ifError(t3Probe.error);
	assert.equal(t3Probe.status, 0, t3Probe.stderr);
	assert.equal(t3Probe.stdout, "1.6.0\n");
	assert.equal(readFileSync(join(installDir, revision, "hydrated"), "utf8"), "fixture hydrated\n");
	assert.equal(readFileSync(join(binDir, "pi"), "utf8"), "existing Pi executable\n");
	const calls = commands();
	assert.deepEqual(calls.find((call) => call.command === "npm").args, [
		"ci",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
	]);
	const fetch = calls.find((call) => call.args.includes("fetch"));
	assert.deepEqual(fetch.args.slice(2), [
		"fetch",
		"--quiet",
		"--depth",
		"1",
		"https://github.com/yaoshining/codey.git",
		revision,
	]);
	assert.deepEqual(readdirSync(installDir), [revision]);
	const profile = join(zshDir, ".zshrc");
	assert.match(readFileSync(profile, "utf8"), /# Codey CLI path/);
	const zsh = spawnSync("zsh", ["-f", "-c", 'source "$1"; command -v codey; codey --version', "codey-test", profile], {
		cwd,
		env: environment,
		encoding: "utf8",
	});
	assert.ifError(zsh.error);
	assert.equal(zsh.status, 0, zsh.stderr);
	assert.equal(zsh.stdout, `${join(binDir, "codey")}\n${codeyVersion}\n`);
});

test("reinstalling a verified revision does not fetch, reinstall or duplicate shell configuration", (t) => {
	const { run, commands, zshDir } = installFixture(t);
	const first = run();
	assert.equal(first.status, 0, first.stderr);
	const second = run();
	assert.equal(second.status, 0, second.stderr);
	assert.doesNotMatch(second.stdout + second.stderr, /installation check passed|SHA256/);
	assert.equal(commands().filter((call) => call.command === "npm").length, 1);
	assert.equal(commands().filter((call) => call.args.includes("fetch")).length, 1);
	const profile = readFileSync(join(zshDir, ".zshrc"), "utf8");
	assert.equal(profile.split("# Codey CLI path").length - 1, 1);
});

test("failed hydration exposes both diagnostic streams and does not install the command", (t) => {
	const { run, binDir, installDir } = installFixture(t);
	const result = run(revision, { CODEY_TEST_HYDRATE_FAIL: "1" });
	assert.equal(result.status, 42);
	assert.match(result.stderr, /fixture hydration stdout diagnostic/);
	assert.match(result.stderr, /fixture hydration stderr diagnostic/);
	assert.equal(existsSync(join(binDir, "codey")), false);
	assert.deepEqual(readdirSync(installDir), []);
});

test("failed smoke check exposes diagnostics and preserves the prior working entry", (t) => {
	const { run, source, installDir, binDir } = installFixture(t);
	assert.equal(run().status, 0);
	const previous = readlinkSync(join(binDir, "codey"));
	writeFileSync(
		join(source, "codey/smoke.mjs"),
		'console.log("fixture smoke stdout diagnostic");\nconsole.error("fixture smoke stderr diagnostic");\nprocess.exitCode = 44;\n',
	);
	const result = run("a".repeat(40));
	assert.equal(result.status, 44);
	assert.match(result.stderr, /fixture smoke stdout diagnostic/);
	assert.match(result.stderr, /fixture smoke stderr diagnostic/);
	assert.equal(readlinkSync(join(binDir, "codey")), previous);
	assert.deepEqual(readdirSync(installDir), [revision]);
});

test("failed dependency installation preserves the prior working entry and removes staging files", (t) => {
	const { run, installDir, binDir, environment, cwd } = installFixture(t);
	const installed = run();
	assert.equal(installed.status, 0, installed.stderr);
	const previous = readlinkSync(join(binDir, "codey"));
	const nextRevision = "a".repeat(40);
	const failed = run(nextRevision, { CODEY_TEST_NPM_FAIL: "1" });
	assert.equal(failed.status, 43);
	assert.equal(readlinkSync(join(binDir, "codey")), previous);
	assert.equal(existsSync(join(installDir, nextRevision)), false);
	assert.deepEqual(readdirSync(installDir), [revision]);
	const version = spawnSync(join(binDir, "codey"), ["--version"], { cwd, env: environment, encoding: "utf8" });
	assert.equal(version.status, 0, version.stderr);
	assert.equal(version.stdout, `${codeyVersion}\n`);
});

test("installer refuses an unrelated command before fetching or running npm", (t) => {
	const { run, commands, binDir } = installFixture(t);
	const entry = join(binDir, "codey");
	writeFileSync(entry, "keep this command\n");
	const result = run();
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /Refusing to overwrite/);
	assert.equal(readFileSync(entry, "utf8"), "keep this command\n");
	assert.deepEqual(commands(), []);
});

test("installer refuses to overwrite an unrelated T3 entry", (t) => {
	const { run, commands, binDir } = installFixture(t);
	const entry = join(binDir, "codey-t3");
	writeFileSync(entry, "another command");
	assert.notEqual(run().status, 0);
	assert.equal(readFileSync(entry, "utf8"), "another command");
	assert.equal(existsSync(join(binDir, "codey")), false);
	assert.deepEqual(commands(), []);
});

test("installer preserves unrelated symlinks outside its root and under non-SHA directories", (t) => {
	for (const location of ["outside", "non-sha"]) {
		const { run, commands, directory, installDir, binDir } = installFixture(t);
		const target =
			location === "outside"
				? join(directory, revision, "codey/bin/codey")
				: join(installDir, "my-other-checkout", "codey/bin/codey");
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, "unrelated executable\n");
		const entry = join(binDir, "codey");
		symlinkSync(target, entry);
		const result = run();
		assert.notEqual(result.status, 0, location);
		assert.match(result.stderr, /Refusing to replace an unrelated link/);
		assert.equal(readlinkSync(entry), target);
		assert.equal(readFileSync(target, "utf8"), "unrelated executable\n");
		assert.deepEqual(commands(), []);
	}
});

test("installer requires a full pinned revision", (t) => {
	const { run, commands } = installFixture(t);
	for (const invalid of ["main", "0123456", "A".repeat(40)]) {
		const result = run(invalid);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /full commit SHA/);
	}
	assert.deepEqual(commands(), []);
});

test("Bash installation updates its active login profile and interactive rc", (t) => {
	const { run, home, environment, cwd, binDir } = installFixture(t, "/bin/bash");
	writeFileSync(join(home, ".profile"), "# Existing profile\n");
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(join(home, ".bash_profile")), false);
	assert.equal(existsSync(join(home, ".bash_login")), false);
	for (const name of [".bashrc", ".profile"]) {
		const profile = join(home, name);
		assert.match(readFileSync(profile, "utf8"), /# Codey CLI path/);
		const bash = spawnSync(
			"bash",
			["--noprofile", "--norc", "-c", 'source "$1"; command -v codey; codey --version', "codey-test", profile],
			{
				cwd,
				env: environment,
				encoding: "utf8",
			},
		);
		assert.ifError(bash.error);
		assert.equal(bash.status, 0, bash.stderr);
		assert.equal(bash.stdout, `${join(binDir, "codey")}\n${codeyVersion}\n`);
	}
});

for (const mode of ["download", "local file"]) {
	test(`archive installer installs and reuses a pinned revision from a ${mode}`, (t) => {
		const { directory, source, installDir, binDir, environment, cwd, run, commands } = installFixture(t);
		const archive = join(directory, "source archive.tar.gz");
		const sha = createSourceArchive(source, archive);
		const overrides = mode === "download"
			? { CODEY_SOURCE_ARCHIVE: "1", CODEY_TEST_ARCHIVE: archive }
			: { CODEY_SOURCE_ARCHIVE_FILE: archive };
		const first = run(sha, overrides);
		assert.ifError(first.error);
		assert.equal(first.status, 0, first.stderr);

		const checkout = join(installDir, sha);
		assert.equal(readFileSync(join(checkout, ".codey-source-revision"), "utf8"), `${sha}\n`);
		assert.equal(readFileSync(join(checkout, "hydrated"), "utf8"), "fixture hydrated\n");
		assert.equal(existsSync(join(checkout, ".git")), false);
		assert.deepEqual(readdirSync(installDir), [sha]);
		assert.equal(readlinkSync(join(binDir, "codey")), join(checkout, "codey/bin/codey"));
		assert.equal(readlinkSync(join(binDir, "codey-t3")), "codey");
		const version = spawnSync(join(binDir, "codey"), ["--pi-version"], { cwd, env: environment, encoding: "utf8" });
		assert.ifError(version.error);
		assert.equal(version.status, 0, version.stderr);
		assert.equal(version.stdout, "1.6.0\n");

		const calls = commands();
		assert.deepEqual(calls.filter(({ command }) => command === "git").map(({ args }) => args), [["get-tar-commit-id"]]);
		assert.equal(calls.filter(({ command }) => command === "npm").length, 1);
		const downloads = calls.filter(({ command }) => command === "curl");
		assert.equal(downloads.length, mode === "download" ? 1 : 0);
		if (mode === "download") {
			assert.ok(downloads[0].args.includes(`https://codeload.github.com/yaoshining/codey/tar.gz/${sha}`));
		}
		rmSync(archive);
		const second = run(sha, overrides);
		assert.ifError(second.error);
		assert.equal(second.status, 0, second.stderr);
		assert.deepEqual(commands(), calls);
		assert.equal(readlinkSync(join(binDir, "codey")), join(checkout, "codey/bin/codey"));
	});
}

test("archive installer rejects a mismatched revision without changing the launcher", (t) => {
	const { directory, source, installDir, binDir, run, commands } = installFixture(t);
	const previous = "123456789abcdef0123456789abcdef012345678";
	const installed = run(previous);
	assert.equal(installed.status, 0, installed.stderr);
	const target = readlinkSync(join(binDir, "codey"));
	const archive = join(directory, "wrong revision.tar.gz");
	assert.notEqual(createSourceArchive(source, archive), revision);
	const result = run(revision, {
		CODEY_SOURCE_ARCHIVE: "1",
		CODEY_TEST_ARCHIVE: archive,
	});
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /Downloaded archive does not match/);
	assert.equal(readlinkSync(join(binDir, "codey")), target);
	assert.equal(existsSync(join(installDir, revision)), false);
	assert.equal(commands().filter(({ command, args }) => command === "git" && args.includes("fetch")).length, 1);
});
