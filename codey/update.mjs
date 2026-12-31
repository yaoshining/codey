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
import {
	getAsset, githubAssets, readReleaseChecksums, readReleaseText, releaseAssetSpecs, releasePlatforms,
	releaseVersion, repository, stableVersion, validateWebsiteVersion, websiteAssets, websiteManifestUrl,
} from "./release-assets.mjs";
import { codeyVersion } from "./version.mjs";

const latest = "https://api.github.com/repos/yaoshining/codey/releases/latest";
const latestPage = `${repository}/releases/latest`;
const tagPath = "/yaoshining/codey/releases/tag/";
const redirects = [301, 302, 303, 307, 308];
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
	if (!releasePlatforms.includes(platform) || host !== process.arch) {
		throw new Error(`Unsupported release platform or non-native Node.js (${platform}, host ${machine()}).`);
	}
	const install = managedInstall(launcher);
	if (/^(?:1|true|yes)$/i.test(process.env.PI_OFFLINE?.trim() ?? "")) throw new Error("Update disabled by PI_OFFLINE.");
	if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw new Error("Update requires TLS certificate verification.");

	const lookup = await lookupRelease(request, signal);
	const { version } = lookup;
	console.log(`Current Codey: ${codeyVersion}; latest official release: ${version}.`);
	const comparison = compareVersions(version, codeyVersion);
	if (comparison < 0) throw new Error("Refusing to downgrade Codey. For an intentional rollback, use the installer for the exact release tag.");
	if (comparison === 0) {
		console.log("Codey is already up to date.");
		return;
	}
	const specs = releaseAssetSpecs(version, [platform]);
	if (check) {
		if (lookup.kind === "api") {
			githubAssets(lookup.release, specs);
			console.log("Update available. Run codey update to download, verify and install it.");
		} else {
			console.log(`Update available. GitHub API is rate-limited; this check confirmed the version, not the install assets. ${lookup.retry}`);
		}
		return;
	}

	let assets;
	if (lookup.kind === "api") {
		assets = githubAssets(lookup.release, specs);
	} else {
		try {
			assets = websiteAssets(lookup.manifest);
		} catch (error) {
			throw new Error(`${error.message} No update installed while GitHub API is rate-limited. ${lookup.retry}`);
		}
	}
	const [sums, ...checksummed] = assets;
	const selected = checksummed.filter((entry) => specs.some(([name]) => entry.name === name));
	const [, bundle] = selected;
	const temp = await mkdtemp(join(realpathSync(tmpdir()), "codey-update-"));
	try {
		try {
			// On the fallback, the whole checksum list must agree with CI's proof.
			await readReleaseChecksums(request, sums, checksummed, signal);
			for (const entry of selected) await download(request, entry, join(temp, entry.name), signal);
		} catch (error) {
			if (lookup.kind === "api") throw error;
			throw new Error(`${error.message} No update installed while GitHub API is rate-limited. ${lookup.retry}`);
		}
		const payload = join(temp, "payload");
		await mkdir(payload);
		const system32 = windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32") : undefined;
		await run(windows ? join(system32, "tar.exe") : "tar", ["-xzf", join(temp, bundle.name), "-C", payload], temp, signal);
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
		if (!launcher || !stableVersion.test(codeyVersion) || lstatSync(join(checkout, ".git"), { throwIfNoEntry: false })) throw source;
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

async function lookupRelease(request, signal) {
	const metadata = await request(latest, { redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
		headers: { "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
	if (metadata.status === 200 && metadata.body) {
		const release = JSON.parse(await readReleaseText(metadata, 2 * 1024 * 1024));
		const version = releaseVersion(release?.tag_name);
		if (!version || release.draft !== false || release.prerelease !== false ||
			typeof release.published_at !== "string" || !Number.isFinite(Date.parse(release.published_at))) {
			throw new Error("GitHub did not return a published stable Codey release (codey-vMAJOR.MINOR.PATCH).");
		}
		return { kind: "api", release, version };
	}
	const retry = await rateLimitRetry(metadata, signal);
	if (!retry) {
		throw new Error(`GitHub release lookup failed (HTTP ${metadata.status}). ${metadata.status === 404 ? "No published release was found; try again after a release is published." : "Try again later."}`);
	}
	try {
		const manifest = await corroborateLatest(request, signal);
		return { kind: "website", manifest, version: manifest.version, retry };
	} catch (error) {
		throw new Error(`GitHub API is rate-limited (HTTP ${metadata.status}). ${error.message} ${retry}`);
	}
}

async function rateLimitRetry(response, signal) {
	if (![403, 429].includes(response.status)) {
		await response.body?.cancel();
		return;
	}
	const remainingZero = response.headers.get("x-ratelimit-remaining") === "0";
	const retryAfter = response.headers.get("retry-after") ?? "";
	const seconds = /^\d{1,10}$/.test(retryAfter) ? Number(retryAfter) : undefined;
	const retryDate = new Date(retryAfter);
	const hasRetryDate = retryDate.toUTCString() === retryAfter && Number.isFinite(retryDate.getTime());
	let message;
	try {
		if (response.body) message = JSON.parse(await readReleaseText(response, 64 * 1024))?.message;
	} catch {
		// Some proxies send no JSON. Require explicit throttling headers in that case.
	}
	signal.throwIfAborted();
	const limited = typeof message === "string" && /^(?:API rate limit exceeded|You have exceeded a secondary rate limit)\b/i.test(message);
	const headersIndicateLimit = (remainingZero && typeof message !== "string") ||
		(response.status === 429 && (remainingZero || seconds !== undefined || hasRetryDate));
	if (!limited && !headersIndicateLimit) return;
	if (seconds !== undefined) return `Try codey update again in ${seconds} seconds (GitHub Retry-After).`;
	if (hasRetryDate) return `Try codey update again after ${retryDate.toISOString()} (GitHub Retry-After).`;
	const reset = response.headers.get("x-ratelimit-reset") ?? "";
	const resetDate = new Date(/^\d{1,12}$/.test(reset) ? Number(reset) * 1000 : NaN);
	if (remainingZero && Number.isFinite(resetDate.getTime())) {
		return `Try codey update again after ${resetDate.toISOString()} (GitHub API rate limit reset).`;
	}
	return "Try codey update again later, when the GitHub API limit clears.";
}

async function corroborateLatest(request, signal) {
	const options = { redirect: "manual", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) };
	const page = await request(latestPage, options);
	await page.body?.cancel();
	const location = page.headers.get("location") ?? "";
	const prefix = location.startsWith("https://github.com") ? `https://github.com${tagPath}` : tagPath;
	// Check the raw redirect, not a URL normalized across path segments or encoded characters.
	// Never follow it; only the exact official tag can corroborate the website.
	const version = redirects.includes(page.status) && location.startsWith(prefix) && releaseVersion(location.slice(prefix.length));
	if (!version) throw new Error("GitHub latest did not redirect to an official stable Codey release tag.");
	const response = await request(websiteManifestUrl, options);
	if (response.status !== 200 || !response.body) {
		await response.body?.cancel();
		throw new Error(`Official website version lookup failed (HTTP ${response.status}).`);
	}
	const text = await readReleaseText(response, 2 * 1024 * 1024);
	let value;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("Invalid website version manifest: expected JSON.");
	}
	const manifest = validateWebsiteVersion(value);
	if (manifest.version !== version) throw new Error("GitHub latest and the official website report different Codey releases.");
	return manifest;
}

async function download(request, entry, path, signal) {
	const response = await getAsset(request, entry.url, signal);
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
