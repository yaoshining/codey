// Exercise the real activation scripts with a private HOME and in-memory GitHub HTTP responses.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
	rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { codeyVersion } from "../version.mjs";

const code = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";
// Windows CI cold PowerShell startup plus native installer smoke can exceed 25s.
// Keep fixture children bounded without terminating a healthy slow activation.
const fixtureTimeout = windows ? 120_000 : 25_000;
const platform = `${process.platform}-${process.arch}`;
const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const tar = windows ? join(system32, "tar.exe") : "tar";
const bash = "/bin/bash";
const powershell = join(system32, "WindowsPowerShell/v1.0/powershell.exe");
const installer = windows ? "Install-Codey.ps1" : "install-release.sh";
const [major, minor] = codeyVersion.split(".");
const version = `${major}.${BigInt(minor) + 10n}.0`;
const oldRev = "1".repeat(40);
const newRev = "2".repeat(40);
const archive = `codey-${version}-${platform}.tar.gz`;
const releases = "https://github.com/yaoshining/codey/releases";
const assetBase = `${releases}/download/codey-v${version}`;
const latest = "https://api.github.com/repos/yaoshining/codey/releases/latest";
const latestPage = `${releases}/latest`;
const website = "https://codey.softeehub.com/version.json";
const primaryLimit = { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798721380" }, message: "API rate limit exceeded for 192.0.2.1." };
const cdn = "https://release-assets.githubusercontent.com/fixture/signed-download?fixture=1";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture(t, { failSmoke = false, markerVersion = version } = {}) {
	// PowerShell stores a long canonical path even when the runner supplies an 8.3 TEMP alias.
	const root = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), "codey-update-test-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "fake home");
	const install = join(root, "custom install #");
	const bin = join(root, "custom bin #");
	const temporary = join(root, "temp");
	const assets = join(root, "http assets");
	const active = join(install, `release-${oldRev}`);
	const next = join(install, `release-${newRev}`);
	const calls = join(root, "requests");
	const runner = join(root, "update-fixture.mjs");
	const transport = join(root, "fetch-fixture.mjs");
	const bashEnv = join(root, "mock-bash-env");
	const profile = join(home, ".bashrc");
	const codeyAgent = join(home, "codey-agent-fixture");
	const piAgent = join(home, "pi-agent-fixture");
	const login = join(codeyAgent, "login-sentinel.json");
	const session = join(codeyAgent, "sessions", "session.jsonl");
	const pi = join(piAgent, "settings.json");
	const pointer = join(bin, ".codey-current.json");
	const entry = join(bin, windows ? "codey.cmd" : "codey");
	const alias = join(bin, windows ? "codey-t3.cmd" : "codey-t3");
	const bootstrap = join(bin, "codey-bootstrap.mjs");
	for (const path of [home, temporary, assets, dirname(login), dirname(session), dirname(pi)]) mkdirSync(path, { recursive: true });
	const preserved = [profile, login, session, pi];
	for (const path of preserved) writeFileSync(path, `untouched ${path}`);
	const env = {
		PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
		OS: process.env.OS, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
		HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
		TMPDIR: temporary, TMP: temporary, TEMP: temporary, SHELL: bash,
		CODEY_INSTALL_DIR: install, CODEY_BIN_DIR: bin, CODEY_CODING_AGENT_DIR: codeyAgent, PI_CODING_AGENT_DIR: piAgent,
	};
	const run = (file, args, vars = {}) => spawnSync(file, args, {
		env: { ...env, ...vars }, cwd: home, encoding: "utf8", timeout: fixtureTimeout,
	});
	function payload(dir, releaseVersion, revision, broken, manifestVersion) {
		const base = join(dir, "codey");
		mkdirSync(join(base, "bin"), { recursive: true });
		for (const name of ["install.sh", "install.ps1", "release-bundle.mjs", "release-assets.mjs", "update.mjs", "windows-bootstrap.mjs", "windows.mjs", "bin/codey"]) {
			copyFileSync(join(code, name), join(base, name));
		}
		writeFileSync(join(base, "version.mjs"), `export const codeyVersion = ${JSON.stringify(releaseVersion)};\n`);
		writeFileSync(join(base, "smoke.mjs"), `import assert from "node:assert/strict";
import { codeyVersion } from "./version.mjs";
assert.equal(process.argv[2], codeyVersion);
assert.equal(${broken}, false, "fixture smoke failed");\n`);
		// The fixture never starts a model runtime, but uses the actual release manifest verifier.
		const marker = { format: "codey-release-v1", version: manifestVersion, revision, platform, windowsLinks: [] };
		if (windows) {
			mkdirSync(join(base, "sandbox"));
			writeFileSync(join(base, "sandbox/bot-capabilities.mjs"), "export function probeBotCapabilities() {}\n");
			mkdirSync(join(dir, "node_modules"));
			marker.windowsLinks.push({ path: "node_modules/codey-fixture", target: "codey" });
		}
		if (process.platform === "darwin") {
			const helper = join(base, "sandbox/macos/reap-worker.release");
			mkdirSync(dirname(helper), { recursive: true });
			writeFileSync(helper, "fixture", { mode: 0o755 });
			marker.reaperSha256 = hash("fixture");
		}
		writeFileSync(join(dir, ".codey-source-revision"), `${revision}\n`);
		writeFileSync(join(dir, ".codey-release.json"), JSON.stringify(marker));
	}
	const oldPayload = join(root, "old payload");
	payload(oldPayload, codeyVersion, oldRev, false, codeyVersion);
	const installPrevious = () => windows
		? run(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", join(code, "install.ps1"),
			"-Revision", oldRev, "-ReleaseDirectory", oldPayload, "-ReleaseVersion", codeyVersion, "-NoPathUpdate"])
		: run(bash, [join(code, "install.sh"), oldRev], { CODEY_RELEASE_DIR: oldPayload, CODEY_RELEASE_VERSION: codeyVersion });
	success(installPrevious());
	if (windows) preserved.push(entry, alias, bootstrap);
	const originals = preserved.map((path) => readFileSync(path, "utf8"));
	const current = () => windows ? JSON.parse(readFileSync(pointer, "utf8")).checkout : dirname(dirname(dirname(readlinkSync(entry))));
	assert.equal(current(), active);

	const target = join(root, "next payload");
	payload(target, version, newRev, failSmoke, markerVersion);
	const packed = run(tar, ["-czf", join(assets, archive), "-C", target, "."]);
	assert.ifError(packed.error);
	assert.equal(packed.status, 0, packed.stderr);
	writeFileSync(join(assets, installer), "THIS DOWNLOADED INSTALLER MUST NEVER BE EXECUTED\n");
	const digest = (name) => hash(readFileSync(join(assets, name)));
	const normalManifest = `${digest(installer)}  ${installer}\n${digest(archive)}  ${archive}\n`;
	const release = { tag_name: `codey-v${version}`, draft: false, prerelease: false, published_at: "2025-12-22T13:04:15Z", assets: [] };
	function releaseFixture({ manifest = normalManifest, ...overrides } = {}) {
		writeFileSync(join(assets, "SHA256SUMS"), manifest);
		release.assets = ["SHA256SUMS", installer, archive].map((name) => ({
			name, state: "uploaded", size: readFileSync(join(assets, name)).length, digest: `sha256:${digest(name)}`,
			browser_download_url: `${assetBase}/${name}`,
		}));
		writeFileSync(join(assets, "latest.json"), JSON.stringify({ ...release, ...overrides }));
		rmSync(calls, { force: true });
	}
	releaseFixture();
	const launcher = windows ? bootstrap : entry;
	writeFileSync(runner, `import "./fetch-fixture.mjs";
import { runUpdateCli } from ${JSON.stringify(pathToFileURL(join(active, "codey/update.mjs")).href)};
process.exitCode = await runUpdateCli(process.argv.slice(2), ${JSON.stringify(launcher)});
`);
	writeFileSync(transport, `import assert from "node:assert/strict";
import { appendFileSync, readFileSync, renameSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
const files = ${JSON.stringify(assets)};
const latest = ${JSON.stringify(latest)}, base = ${JSON.stringify(assetBase)}, cdn = ${JSON.stringify(cdn)};
const page = ${JSON.stringify(latestPage)}, website = ${JSON.stringify(website)};
const archive = ${JSON.stringify(archive)};
globalThis.fetch = (url, options) => {
	assert.equal(options.redirect, "manual");
	appendFileSync(${JSON.stringify(calls)}, url + "\\n");
	if (url === latest) {
		assert.equal(options.headers.Accept, "application/vnd.github+json");
		assert.ok(!new Headers(options.headers).has("Authorization"));
		if (process.env.MOCK_API) {
			const { status, headers, message } = JSON.parse(process.env.MOCK_API);
			return new Response(message === undefined ? null : JSON.stringify({ message }), { status, headers });
		}
		if (process.env.MOCK_HTTP) return new Response(null, { status: 503 });
		return new Response(readFileSync(join(files, "latest.json")));
	}
	assert.equal(options.headers, undefined);
	if (url === page) {
		assert.equal(options.cache, "no-store");
		const { status, location } = JSON.parse(process.env.MOCK_PAGE);
		return new Response(null, { status, headers: location ? { Location: location } : undefined });
	}
	if (url === website) {
		assert.equal(options.cache, "no-store");
		if (process.env.MOCK_SITE_REDIRECT) return Response.redirect(process.env.MOCK_SITE_REDIRECT);
		return new Response(readFileSync(join(files, "website.json")));
	}
	if (url === base + "/" + archive) return Response.redirect(process.env.MOCK_REDIRECT || cdn);
	if (url === cdn) {
		if (process.env.MOCK_INTERRUPT) {
			console.log("interrupt fixture ready");
			return new Promise((_resolve, reject) => {
				const keepAlive = setInterval(() => {}, 1000);
				options.signal.addEventListener("abort", () => { clearInterval(keepAlive); reject(options.signal.reason); });
			});
		}
		if (process.env.MOCK_SWITCH) {
			const previous = ${JSON.stringify(join(install, `release-${"3".repeat(40)}`))};
			if (${windows}) {
				const path = ${JSON.stringify(pointer)};
				writeFileSync(path + ".fixture", JSON.stringify({ format: "codey-install-v1", checkout: previous }));
				renameSync(path + ".fixture", path);
			} else {
				const path = ${JSON.stringify(entry)};
				symlinkSync(join(previous, "codey/bin/codey"), path + ".fixture");
				renameSync(path + ".fixture", path);
			}
		}
		return new Response(readFileSync(join(files, archive)));
	}
	const name = url.slice(base.length + 1);
	assert.ok(url.startsWith(base) && ["SHA256SUMS", ${JSON.stringify(installer)}].includes(name), "Unexpected HTTP request: " + url);
	return new Response(readFileSync(join(files, name)));
};
`);
	const transportUrl = pathToFileURL(transport).href;
	if (!windows) {
		// The Unix launcher clears NODE_OPTIONS. Preload the mock at its final
		// exec handoff without changing any of the installed files.
		writeFileSync(bashEnv, `exec() {
	if [[ "$1" == node ]]; then
		shift
		builtin exec "$MOCK_NODE" --import "$MOCK_FETCH" "$@"
	fi
	builtin exec "$@"
}
`);
	}
	const launch = (useAlias, args, vars) => {
		const command = useAlias ? alias : entry;
		return windows ? spawnSync(env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `""${command}" ${args.join(" ")}"`], {
			env: { ...env, ...vars }, cwd: home, encoding: "utf8", timeout: fixtureTimeout, windowsVerbatimArguments: true,
		}) : run(bash, [command, ...args], vars);
	};
	return { install, active, next, assets, releaseFixture, current, runner, env, installPrevious,
		launch: (useAlias, ...args) => launch(useAlias, args, { PI_OFFLINE: "1" }),
		fallback: (args, { api = primaryLimit, page = {}, manifest = {}, env: overrides = {}, useAlias = false } = {}) => {
			const value = { version, piVersion: "1.12.0", tag: `codey-v${version}`, publishedAt: release.published_at, ...manifest };
			writeFileSync(join(assets, "website.json"), JSON.stringify(value));
			rmSync(calls, { force: true });
			return launch(useAlias, ["update", ...args], {
				...(windows ? { NODE_OPTIONS: `--import=${transportUrl}` } : {
					BASH_ENV: bashEnv, MOCK_NODE: process.execPath, MOCK_FETCH: transportUrl,
				}),
				MOCK_API: JSON.stringify(api), MOCK_PAGE: JSON.stringify({ status: 302, location: `${releases}/tag/${value.tag}`, ...page }),
				...overrides,
			});
		},
		completeProof: () => {
			const names = ["Install-Codey.ps1", "install-release.sh",
				...["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"].map((p) => `codey-${version}-${p}.tar.gz`)];
			const entries = names.map((name) => {
				const bytes = [installer, archive].includes(name) ? readFileSync(join(assets, name)) : Buffer.from(name);
				return { name, size: bytes.length, sha256: hash(bytes) };
			});
			const sums = Buffer.from(entries.map(({ name, sha256 }) => `${sha256}  ${name}\n`).join(""));
			writeFileSync(join(assets, "SHA256SUMS"), sums);
			return { format: "codey-release-assets-v1", assets: [...entries, { name: "SHA256SUMS", size: sums.length, sha256: hash(sums) }] };
		},
		requests: () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
		update: (args = [], vars = {}) => run(process.execPath, [runner, ...args], {
			// Even different overrides must not redirect an update to another install or bin directory.
			CODEY_INSTALL_DIR: join(root, "unrelated install"), CODEY_BIN_DIR: join(root, "unrelated bin"), ...vars,
		}),
		unchanged: () => {
			assert.deepEqual(preserved.map((path) => readFileSync(path, "utf8")), originals);
			assert.ok(existsSync(active));
			assert.ok(!existsSync(join(root, "unrelated install")));
			assert.ok(windows || readlinkSync(alias) === "codey");
		},
	};
}

function success(result) {
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr + result.stdout);
	return result.stdout;
}

function failure(result, message, status = 1) {
	assert.ifError(result.error);
	assert.equal(result.status, status, result.stderr + result.stdout);
	assert.match(result.stderr, message);
}

test("managed self-update checks without assets, then verifies, smoke-tests and activates the native bundle", (t) => {
	const f = fixture(t);
	for (const alias of [false, true]) {
		assert.match(success(f.launch(alias, "update", "--help")), /Usage:\s+codey update/);
		failure(f.launch(alias, "update", "--check"), /PI_OFFLINE/);
	}
	assert.ok(success(f.update(["--check"])).includes(`Current Codey: ${codeyVersion}; latest official release: ${version}.\nUpdate available`));
	assert.deepEqual(f.requests(), [latest]);
	assert.equal(f.current(), f.active);
	assert.ok(!existsSync(f.next));
	const output = success(f.update());
	assert.ok(output.includes(`Updated Codey from ${codeyVersion} to ${version}.`));
	assert.ok(output.includes(`Rollback: verify and run the ${codeyVersion} installer from ${releases}/tag/codey-v${codeyVersion}`));
	assert.equal(f.current(), f.next);
	if (windows) assert.equal(realpathSync.native(join(f.next, "node_modules/codey-fixture")), realpathSync.native(join(f.next, "codey")));
	assert.deepEqual(f.requests(), [latest, latest, `${assetBase}/SHA256SUMS`, `${assetBase}/${installer}`, `${assetBase}/${archive}`, cdn]);
	f.unchanged();
	assert.ok(!existsSync(join(f.install, ".codey-install.lock")));
	success(f.installPrevious());
	assert.equal(f.current(), f.active);
	assert.ok(existsSync(f.next));
	f.unchanged();
});

test("bad tags, drafts, prereleases, Pi flags, downgrades, missing assets and offline fail closed", (t) => {
	const f = fixture(t);
	for (const invalid of ["v1.12.0", "codey-v0.03.1", "codey-v0.3.1+dev", "codey-v0.3.1-rc.1", "codey-v../0.3.1", "codey-v0.3.1\n"]) {
		f.releaseFixture({ tag_name: invalid });
		failure(f.update(), /published stable Codey release/);
		assert.deepEqual(f.requests(), [latest]);
	}
	for (const bad of [{ draft: true }, { prerelease: true }, { published_at: null }]) {
		f.releaseFixture(bad);
		failure(f.update(), /published stable Codey release/);
	}
	f.releaseFixture({ tag_name: "codey-v0.1.9" });
	failure(f.update(), /Refusing to downgrade Codey/);
	f.releaseFixture({ tag_name: `codey-v${codeyVersion}` });
	assert.match(success(f.update()), /already up to date/);
	assert.deepEqual(f.requests(), [latest]);
	f.releaseFixture({ assets: [] });
	failure(f.update(["--check"]), /Missing or invalid official release asset/);
	f.releaseFixture();
	failure(f.update([], { MOCK_HTTP: "1" }), /HTTP 503/);
	f.releaseFixture();
	failure(f.update([], { PI_OFFLINE: "true" }), /PI_OFFLINE/);
	for (const args of [["pi"], ["--self"], ["--all"], ["--force"], ["--extensions"], ["--models"], ["--check", "--check"]]) {
		failure(f.update(args), /Usage:\s+codey update/, 2);
	}
	assert.deepEqual(f.requests(), []);
	assert.equal(f.current(), f.active);
	f.unchanged();
});

test("untrusted redirects, bad checksum manifests and tampered assets never activate", (t) => {
	const f = fixture(t);
	for (const redirect of ["https://example.invalid/asset", "http://release-assets.githubusercontent.com/file", "https://release-assets.githubusercontent.com.evil.invalid/file"]) {
		failure(f.update([], { MOCK_REDIRECT: redirect }), /Refusing a release asset redirect/);
		assert.ok(!f.requests().includes(redirect));
	}
	const installerMetadata = JSON.parse(readFileSync(join(f.assets, "latest.json"), "utf8")).assets;
	f.releaseFixture({ assets: installerMetadata.map((asset) => asset.name === installer ? { ...asset, digest: null } : asset) });
	failure(f.update(), /Missing or invalid official release asset/);
	assert.deepEqual(f.requests(), [latest]);
	const normalManifest = readFileSync(join(f.assets, "SHA256SUMS"), "utf8");
	for (const manifest of [`${"0".repeat(64)}  ${installer}\n`, normalManifest + normalManifest]) {
		f.releaseFixture({ manifest });
		failure(f.update(), /mismatched SHA256SUMS entry/);
	}
	f.releaseFixture();
	const sums = join(f.assets, "SHA256SUMS");
	const original = readFileSync(sums);
	const tampered = Buffer.from(original);
	tampered[0] ^= 1;
	writeFileSync(sums, tampered);
	failure(f.update(), /SHA256SUMS checksum/);
	writeFileSync(sums, original);
	for (const asset of [installer, archive]) {
		const path = join(f.assets, asset);
		const clean = readFileSync(path);
		const changed = Buffer.from(clean);
		changed[0] ^= 1;
		writeFileSync(path, changed);
		failure(f.update(), /Checksum or size mismatch/);
		writeFileSync(path, clean);
	}
	assert.equal(f.current(), f.active);
	assert.ok(!existsSync(f.next));
	f.unchanged();
});

// The self-updater added in #110 must work behind a shared GitHub API quota.
test("installed codey update confirms the same version on primary and secondary rate limits, including a legacy manifest", (t) => {
	const f = fixture(t);
	const tag = `codey-v${codeyVersion}`;
	const manifest = { version: codeyVersion, tag };
	for (const api of [primaryLimit, { status: 403, headers: { "x-ratelimit-remaining": "0" } },
		{ status: 403, message: "You have exceeded a secondary rate limit. Please try again later." },
		{ status: 429, message: "Too Many Requests", headers: { "retry-after": "60" } }]) {
		assert.match(success(f.fallback([], { api, manifest })), /already up to date/);
		assert.deepEqual(f.requests(), [latest, latestPage, website]);
	}
	const options = { manifest, page: { location: `/yaoshining/codey/releases/tag/${tag}` }, useAlias: true };
	assert.match(success(f.fallback(["--check"], options)), /already up to date/);
	assert.deepEqual(f.requests(), [latest, latestPage, website]);
	assert.equal(f.current(), f.active);
	f.unchanged();
});

test("a bare or non-rate-limit API rejection never enters the fallback", (t) => {
	const f = fixture(t);
	for (const api of [{ status: 403 }, { status: 403, message: "Resource not accessible by integration", headers: primaryLimit.headers },
		{ status: 403, headers: { "retry-after": "60" } }, { status: 429 }, { status: 404 }, { status: 302, headers: { location: latestPage } }]) {
		failure(f.fallback(["--check"], { api }), new RegExp(`GitHub release lookup failed \\(HTTP ${api.status}\\)`));
		assert.deepEqual(f.requests(), [latest]);
	}
	failure(f.fallback([], { env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } }), /requires TLS certificate verification/);
	assert.deepEqual(f.requests(), []);
	assert.equal(f.current(), f.active);
});

test("fallback does not follow redirects or accept unpublished, stale, or malformed version metadata", (t) => {
	const f = fixture(t);
	const tag = `codey-v${version}`;
	for (const location of [`https://github.com/another/codey/releases/tag/${tag}`, `http://github.com/yaoshining/codey/releases/tag/${tag}`,
		`https://github.com:443/yaoshining/codey/releases/tag/${tag}`, `https://user@github.com/yaoshining/codey/releases/tag/${tag}`,
		`https://github.com.evil.invalid/yaoshining/codey/releases/tag/${tag}`, `//github.com/yaoshining/codey/releases/tag/${tag}`,
		`${releases}/tag/${tag}?`, `${releases}/tag/${tag}#`, `${releases}/tag/${tag}%0a`, `${releases}/tag/${tag}-rc.1`,
		`${releases}/tag/${tag}/../${tag}`, `${releases}/tag/v${version}`, "https://github.com/yaoshining/codey/releases", null]) {
		failure(f.fallback([], { page: { location } }), /did not redirect to an official stable Codey release tag.*2026-12-31T12:49:40.000Z/);
		assert.deepEqual(f.requests(), [latest, latestPage]);
	}
	failure(f.fallback([], { page: { status: 404 } }), /did not redirect to an official stable Codey release tag/);
	assert.deepEqual(f.requests(), [latest, latestPage]);
	const location = `${releases}/tag/${tag}`;
	failure(f.fallback(["--check"], { page: { location }, manifest: { version: codeyVersion, tag: `codey-v${codeyVersion}` } }), /report different Codey releases/);
	assert.deepEqual(f.requests(), [latest, latestPage, website]);
	failure(f.fallback([], { page: { location }, manifest: { tag: `codey-v${codeyVersion}` } }), /Invalid website version manifest/);
	assert.deepEqual(f.requests(), [latest, latestPage, website]);
	failure(f.fallback([], { manifest: { version: "0.0.0", tag: "codey-v0.0.0" } }), /Refusing to downgrade/);
	failure(f.fallback([], { env: { MOCK_SITE_REDIRECT: "https://example.invalid/version.json" } }), /website version lookup failed \(HTTP 302\)/);
	assert.deepEqual(f.requests(), [latest, latestPage, website]);
	assert.equal(f.current(), f.active);
});

test("fallback --check reports a newer legacy version but install requires complete asset proof", (t) => {
	const f = fixture(t);
	assert.match(success(f.fallback(["--check"])), /Update available.*confirmed the version, not the install assets/);
	assert.deepEqual(f.requests(), [latest, latestPage, website]);
	const complete = f.completeProof();
	const [first, ...rest] = complete.assets;
	for (const releaseAssets of [undefined, { ...complete, format: "future-proof" }, { ...complete, assets: rest },
		{ ...complete, assets: [...rest, rest[0]] }, { ...complete, assets: [{ ...first, sha256: null }, ...rest] },
		{ ...complete, assets: [{ ...first, size: -1 }, ...rest] },
		{ ...complete, assets: [{ ...first, url: "https://example.invalid/installer" }, ...rest] }]) {
		failure(f.fallback([], { manifest: { releaseAssets } }), /website release asset proof.*2026-12-31T12:49:40.000Z/);
		assert.deepEqual(f.requests(), [latest, latestPage, website]);
	}
	failure(f.fallback([], { api: { status: 429, headers: { "retry-after": "60" } } }), /in 60 seconds \(GitHub Retry-After\)/);
	assert.deepEqual(f.requests(), [latest, latestPage, website]);
	assert.equal(f.current(), f.active);
	assert.ok(!existsSync(f.next));
	f.unchanged();
});

test("installed codey update cross-checks the full CI proof before activating a fallback release", (t) => {
	const f = fixture(t);
	const complete = f.completeProof();
	const sums = join(f.assets, "SHA256SUMS");
	const unmodified = readFileSync(sums, "utf8");
	const manifest = { releaseAssets: complete };
	writeFileSync(sums, "g" + unmodified.slice(1));
	failure(f.fallback([], { manifest }), /SHA256SUMS checksum or size mismatch.*GitHub API rate limit reset/);
	assert.deepEqual(f.requests(), [latest, latestPage, website, `${assetBase}/SHA256SUMS`]);
	writeFileSync(sums, unmodified);
	// Even a digest for the other platform's installer must agree with SHA256SUMS.
	const other = windows ? "install-release.sh" : "Install-Codey.ps1";
	const differentProof = { ...complete, assets: complete.assets.map((entry) => entry.name === other ? { ...entry, sha256: "0".repeat(64) } : entry) };
	failure(f.fallback([], { manifest: { releaseAssets: differentProof } }), /mismatched SHA256SUMS entry/);
	assert.deepEqual(f.requests(), [latest, latestPage, website, `${assetBase}/SHA256SUMS`]);
	const path = join(f.assets, archive);
	const clean = readFileSync(path);
	const changed = Buffer.from(clean);
	changed[0] ^= 1;
	writeFileSync(path, changed);
	failure(f.fallback([], { manifest }), /Checksum or size mismatch/);
	assert.equal(f.current(), f.active);
	assert.ok(!existsSync(f.next));
	writeFileSync(path, clean);
	assert.match(success(f.fallback([], { manifest })), /Updated Codey from .* to .*\./);
	assert.deepEqual(f.requests(), [latest, latestPage, website, `${assetBase}/SHA256SUMS`, `${assetBase}/${installer}`, `${assetBase}/${archive}`, cdn]);
	assert.equal(f.current(), f.next);
	f.unchanged();
	success(f.installPrevious());
	assert.equal(f.current(), f.active);
	assert.ok(existsSync(f.next));
});

test("manifest and smoke failures preserve the old release", (t) => {
	const invalid = fixture(t, { markerVersion: codeyVersion });
	failure(invalid.update(), /Release manifest does not match/);
	assert.equal(invalid.current(), invalid.active);
	assert.ok(!existsSync(invalid.next));
	const smoke = fixture(t, { failSmoke: true });
	failure(smoke.update(), /fixture smoke failed/);
	assert.equal(smoke.current(), smoke.active);
	assert.ok(!existsSync(smoke.next));
	assert.ok(!existsSync(join(smoke.install, ".codey-install.lock")));
	smoke.unchanged();
});

test("installer lock and stale selection prevent concurrent activation", (t) => {
	const f = fixture(t);
	const lock = join(f.install, ".codey-install.lock");
	if (windows) writeFileSync(lock, "held");
	else mkdirSync(lock);
	failure(f.update(), /Cannot acquire .*\.codey-install\.lock/);
	assert.equal(f.current(), f.active);
	rmSync(lock, { recursive: true });
	failure(f.update([], { MOCK_SWITCH: "1" }), /active Codey checkout (?:or launcher )?changed/);
	assert.equal(f.current(), join(f.install, `release-${"3".repeat(40)}`));
	assert.ok(!existsSync(f.next));
	assert.ok(!existsSync(lock));
});

test("interruption during a download leaves the active release alone", { skip: windows, timeout: 20_000 }, async (t) => {
	const f = fixture(t);
	const child = spawn(process.execPath, [f.runner], { env: { ...f.env, MOCK_INTERRUPT: "1" }, stdio: ["ignore", "pipe", "pipe"] });
	t.after(() => child.kill("SIGKILL"));
	const closed = once(child, "close");
	let stdout = "", stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		stdout += chunk;
		if (stdout.includes("interrupt fixture ready")) child.kill("SIGTERM");
	});
	child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
	assert.deepEqual(await closed, [130, null], stderr);
	assert.match(stderr, /Update interrupted/);
	assert.equal(f.current(), f.active);
	assert.ok(!existsSync(f.next));
});

test("the source launcher never starts Pi to handle update", (t) => {
	const home = mkdtempSync(join(realpathSync(tmpdir()), "codey-source-update-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const env = { ...process.env, HOME: home, USERPROFILE: home, CODEY_INSTALL_DIR: home, CODEY_BIN_DIR: home, PI_OFFLINE: "1" };
	delete env.NODE_OPTIONS;
	const run = (...args) => windows
		? spawnSync(process.execPath, [join(code, "windows.mjs"), "update", ...args], { env, cwd: home, encoding: "utf8" })
		: spawnSync(bash, [join(code, "bin/codey"), "update", ...args], { env, cwd: home, encoding: "utf8" });
	assert.match(success(run("--help")), /Usage:\s+codey update/);
	failure(run("--check"), /requires the active installer-managed Codey release/);
	failure(run("pi"), /Usage:\s+codey update/, 2);
});
