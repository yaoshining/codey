// Update the active, installer-managed Codey release without starting Pi.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { machine, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { codeyVersion } from "./version.mjs";

const repository = "https://github.com/yaoshining/codey";
const latest = "https://api.github.com/repos/yaoshining/codey/releases/latest";
const stable = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const sha256 = /^[0-9a-f]{64}$/;
const platform = `${process.platform}-${process.arch}`;
const windows = process.platform === "win32";
const checkout = fileURLToPath(new URL("../", import.meta.url));
const usage = "Usage:\n  codey update [--check]\n\nCheck for or install the latest official Codey release. Does not update Pi or extensions.";

export async function runUpdateCli(args, launcher, request = fetch) {
	if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
		console.log(usage);
		return 0;
	}
	const check = args.length === 1 && args[0] === "--check";
	if (args.length && !check) {
		console.error(usage);
		return 2;
	}
	const controller = new AbortController();
	const interrupt = () => controller.abort(new Error("Update interrupted. Run codey --version to confirm the active release."));
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	try {
		await update(launcher, check, request, controller.signal);
		return 0;
	} catch (error) {
		console.error(`Codey: ${controller.signal.aborted ? controller.signal.reason.message : error.message}`);
		return controller.signal.aborted ? 130 : 1;
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
	}
}

async function update(launcher, check, request, signal) {
	const host = { aarch64: "arm64", arm64: "arm64", x86_64: "x64", amd64: "x64", x64: "x64" }[machine().toLowerCase()];
	if (!["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"].includes(platform) || host !== process.arch) {
		throw new Error(`Unsupported release platform or non-native Node.js (${platform}, host ${machine()}).`);
	}
	const install = managedInstall(launcher);
	if (/^(?:1|true|yes)$/i.test(process.env.PI_OFFLINE?.trim() ?? "")) throw new Error("Update disabled by PI_OFFLINE.");
	if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw new Error("Update requires TLS certificate verification.");

	const metadata = await get(request, latest, signal, { api: true });
	const release = JSON.parse(await readText(metadata, 2 * 1024 * 1024));
	const tag = release?.tag_name;
	const version = typeof tag === "string" && tag.startsWith("codey-v") ? tag.slice(7) : "";
	if (!stable.test(version) || release.draft !== false || release.prerelease !== false ||
		typeof release.published_at !== "string" || !Number.isFinite(Date.parse(release.published_at))) {
		throw new Error("GitHub did not return a published stable Codey release (codey-vMAJOR.MINOR.PATCH).");
	}
	console.log(`Current Codey: ${codeyVersion}; latest official release: ${version}.`);
	const comparison = compareVersions(version, codeyVersion);
	if (comparison < 0) throw new Error("Refusing to downgrade Codey. For an intentional rollback, use the installer for the exact release tag.");
	if (comparison === 0) {
		console.log("Codey is already up to date.");
		return;
	}
	const installer = windows ? "Install-Codey.ps1" : "install-release.sh";
	const archive = `codey-${version}-${platform}.tar.gz`;
	const sums = asset(release, "SHA256SUMS", 64 * 1024);
	const script = asset(release, installer, 1024 * 1024);
	const bundle = asset(release, archive, 1024 * 1024 * 1024);
	if (check) {
		console.log("Update available. Run codey update to download, verify and install it.");
		return;
	}

	const temp = await mkdtemp(join(realpathSync(tmpdir()), "codey-update-"));
	try {
		const manifest = await readText(await get(request, sums.url, signal), sums.size, sums.digest);
		for (const entry of [script, bundle]) {
			const lines = manifest.split(/\r?\n/).map((line) => line.trim().split(/\s+/)).filter((fields) => fields[1] === entry.name);
			if (lines.length !== 1 || lines[0].length !== 2 || lines[0][0] !== entry.digest) {
				throw new Error(`Missing, duplicate or mismatched SHA256SUMS entry for ${entry.name}.`);
			}
			await download(request, entry, join(temp, entry.name), signal);
		}
		const payload = join(temp, "payload");
		await mkdir(payload);
		const system32 = windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32") : undefined;
		await run(windows ? join(system32, "tar.exe") : "tar", ["-xzf", join(temp, archive), "-C", payload], temp, signal);
		const next = releaseMarker(payload, version);

		// Reuse the *installed* platform installer. It verifies the authenticated
		// payload, smoke-tests it, and switches only the managed activation point.
		// Never run the downloaded public installer or let it fetch another copy.
		const env = { ...process.env, CODEY_INSTALL_DIR: install.root, CODEY_BIN_DIR: install.bin,
			PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}` };
		for (const key of ["BASH_ENV", "ENV", "NODE_OPTIONS", "NODE_PATH", "CODEY_SMOKE_CODEY", "CODEY_SMOKE_CODEY_T3"]) delete env[key];
		if (windows) {
			await run(join(system32, "WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive",
				"-ExecutionPolicy", "RemoteSigned", "-File", join(checkout, "codey/install.ps1"),
				"-Revision", next.revision, "-ReleaseDirectory", payload, "-ReleaseVersion", version,
				"-ExpectedCheckout", install.active, "-NoPathUpdate"], temp, signal, env);
		} else {
			await run("/bin/bash", [join(checkout, "codey/install.sh"), next.revision], temp, signal,
				{ ...env, CODEY_RELEASE_DIR: payload, CODEY_RELEASE_VERSION: version, CODEY_EXPECTED_CHECKOUT: install.active });
		}
		console.log(`Updated Codey from ${codeyVersion} to ${version}.`);
		console.log(`Rollback: verify and run the ${codeyVersion} installer from ${repository}/releases/tag/codey-v${codeyVersion} with the same install and bin directories.`);
	} finally {
		await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
			console.error(`Codey: Could not remove temporary update files at ${temp}.`);
		});
	}
}

function managedInstall(launcher) {
	const source = new Error("Self-update requires the active installer-managed Codey release. For source/dev builds, update the reviewed checkout yourself or install a published release separately.");
	try {
		if (!launcher || !stable.test(codeyVersion) || lstatSync(join(checkout, ".git"), { throwIfNoEntry: false })) throw source;
		const { revision } = releaseMarker(checkout, codeyVersion);
		// Windows may expose the very same directory through a short 8.3 path.
		const active = windows ? realpathSync.native(checkout) : realpathSync(checkout);
		if (basename(active) !== `release-${revision}`) throw source;
		const binPath = dirname(resolve(launcher));
		const bin = windows ? realpathSync.native(binPath) : realpathSync(binPath);
		if (windows) {
			if (basename(launcher) !== "codey-bootstrap.mjs") throw source;
			const pointer = JSON.parse(readFileSync(join(bin, ".codey-current.json"), "utf8"));
			if (pointer.format !== "codey-install-v1" || typeof pointer.checkout !== "string" ||
				!isAbsolute(pointer.checkout) || lstatSync(pointer.checkout).isSymbolicLink() ||
				relative(realpathSync.native(pointer.checkout), active) !== "") throw source;
		} else {
			const name = basename(launcher);
			if (name !== "codey" && name !== "codey-t3") throw source;
			if (name === "codey-t3" && readlinkSync(join(bin, name)) !== "codey") throw source;
			if (readlinkSync(join(bin, "codey")) !== join(active, "codey/bin/codey")) throw source;
		}
		return { active, bin, root: dirname(active) };
	} catch {
		throw source;
	}
}

function releaseMarker(dir, version) {
	const marker = JSON.parse(readFileSync(join(dir, ".codey-release.json"), "utf8"));
	if (marker?.format !== "codey-release-v1" || marker.version !== version || marker.platform !== platform ||
		typeof marker.revision !== "string" || !/^[0-9a-f]{40}$/.test(marker.revision) ||
		readFileSync(join(dir, ".codey-source-revision"), "utf8").trim() !== marker.revision) {
		throw new Error("Release manifest does not match the Codey version, revision or platform.");
	}
	return marker;
}

function compareVersions(target, current) {
	const parts = target.split(".");
	for (const [index, from] of current.split(".").entries()) {
		const to = parts[index];
		if (to.length !== from.length) return Math.sign(to.length - from.length);
		if (to !== from) return to > from ? 1 : -1;
	}
	return 0;
}

function asset(release, name, limit) {
	const url = `${repository}/releases/download/${release.tag_name}/${name}`;
	const matches = Array.isArray(release.assets) ? release.assets.filter((entry) => entry?.name === name) : [];
	const entry = matches[0];
	if (matches.length !== 1 || entry.state !== "uploaded" || entry.browser_download_url !== url ||
		!Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > limit ||
		typeof entry.digest !== "string" || !entry.digest.startsWith("sha256:") || !sha256.test(entry.digest.slice(7))) {
		throw new Error(`Missing or invalid official release asset: ${name}.`);
	}
	return { name, url, size: entry.size, digest: entry.digest.slice(7) };
}

async function get(request, url, signal, { api = false } = {}) {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(api ? 30_000 : 10 * 60_000)]);
	for (let redirects = 0; ; redirects++) {
		const response = await request(url, { redirect: "manual", signal: deadline, headers: api ? {
			"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
		} : undefined });
		if (response.status === 200 && response.body) return response;
		await response.body?.cancel();
		const location = response.headers.get("location");
		if (api || redirects >= 3 || ![301, 302, 303, 307, 308].includes(response.status) || !location) {
			throw new Error(`GitHub ${api ? "release lookup" : "asset download"} failed (HTTP ${response.status}).`);
		}
		const next = new URL(location, url);
		if (!["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"].includes(next.origin) || next.username || next.password) {
			throw new Error("Refusing a release asset redirect outside GitHub's HTTPS asset hosts.");
		}
		url = next.href;
	}
}

async function readText(response, limit, digest) {
	const chunks = [];
	let bytes = 0;
	for await (const chunk of response.body) {
		bytes += chunk.length;
		if (bytes > limit) throw new Error("GitHub response exceeds its expected size.");
		chunks.push(chunk);
	}
	const data = Buffer.concat(chunks, bytes);
	if (digest && (bytes !== limit || createHash("sha256").update(data).digest("hex") !== digest)) {
		throw new Error("SHA256SUMS checksum or size mismatch.");
	}
	return data.toString("utf8");
}

async function download(request, entry, path, signal) {
	const response = await get(request, entry.url, signal);
	const hash = createHash("sha256");
	let size = 0;
	await pipeline(response.body, new Transform({
		transform(chunk, _encoding, done) {
			size += chunk.length;
			if (size > entry.size) return done(new Error(`Unexpected size for ${entry.name}.`));
			hash.update(chunk);
			done(null, chunk);
		},
	}), createWriteStream(path, { flags: "wx" }), { signal });
	if (size !== entry.size || hash.digest("hex") !== entry.digest) throw new Error(`Checksum or size mismatch for ${entry.name}.`);
}

async function run(command, args, cwd, signal, env = process.env) {
	signal.throwIfAborted();
	await new Promise((resolveRun, reject) => {
		const child = spawn(command, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"], signal });
		let failure;
		child.on("error", (error) => { failure = error; });
		// Wait for the installer to finish cleanup before deleting its input files.
		child.on("close", (code, killed) => {
			if (failure) reject(failure);
			else if (code !== 0) reject(new Error(`${basename(command)} failed (${killed ?? code}); confirm the active release with codey --version.`));
			else resolveRun();
		});
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.exitCode = await runUpdateCli(process.argv.slice(3), process.argv[2]);
}
